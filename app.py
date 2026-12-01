import json
import logging
import os
from contextlib import closing
from functools import cache
from io import BytesIO
from pathlib import Path
from re import fullmatch, split
from threading import Lock
from time import monotonic
from traceback import extract_tb
from typing import Annotated, BinaryIO, Iterator, Literal
from uuid import uuid4
from xml.sax.saxutils import escape

import av
import numpy as np
from docx import Document
from docx.shared import Pt
from fastapi import FastAPI, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate
from starlette.datastructures import Headers

STATIC = Path(__file__).resolve().parent / "static"
AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".webm", ".mp4"}
MAX_AUDIO_BYTES = 250 * 1024 * 1024
SAMPLE_RATE = 16_000
CHUNK_SAMPLES = 30 * 60 * SAMPLE_RATE
model_lock = Lock()
diagnostic_logger = logging.getLogger("nota.diagnostics")
diagnostic_logger.setLevel(logging.INFO)
diagnostic_logger.addHandler(logging.StreamHandler())
diagnostic_logger.propagate = False


class RequestDiagnostics:
    def __init__(self, path, headers):
        candidate = headers.get("x-nota-request-id", "")
        self.request_id = candidate if fullmatch(r"[a-f0-9]{32}", candidate) else uuid4().hex
        trace = headers.get("x-cloud-trace-context", "").split("/", 1)[0]
        self.trace_id = trace if fullmatch(r"[a-f0-9]{32}", trace) else None
        self.path = path
        self.started = monotonic()
        self.stage = "request_started"

    def log(self, event, *, level=logging.INFO, **fields):
        if event not in {"response_started", "request_finished", "client_disconnected"}:
            self.stage = event
        diagnostic_logger.log(level, json.dumps({
            "severity": logging.getLevelName(level),
            "event": event,
            "request_id": self.request_id,
            "trace_id": self.trace_id,
            "path": self.path,
            "elapsed_ms": round((monotonic() - self.started) * 1000),
            **fields,
        }))

    def error(self, exc):
        self.log(
            "request_error",
            level=logging.ERROR,
            failed_stage=self.stage,
            error_type=type(exc).__name__,
            stack=[f"{Path(frame.filename).name}:{frame.lineno}:{frame.name}"
                   for frame in extract_tb(exc.__traceback__)],
        )


class DiagnosticMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path")
        if scope["type"] != "http" or scope["method"] != "POST" or path not in {"/api/transcribe", "/api/export"}:
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        diagnostics = RequestDiagnostics(path, headers)
        scope.setdefault("state", {})["diagnostics"] = diagnostics
        content_length = headers.get("content-length", "")
        diagnostics.log("request_started", http_version=scope.get("http_version"),
                        content_length=int(content_length) if fullmatch(r"[0-9]{1,15}", content_length) else None)
        received = 0
        progress_interval = 32 * 1024 * 1024
        status = None
        response_complete = False

        async def receive_with_diagnostics():
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                previous = received
                received += len(message.get("body", b""))
                if not message.get("more_body", False):
                    diagnostics.log("request_body_received", received_bytes=received)
                elif previous == 0 or received // progress_interval > previous // progress_interval:
                    diagnostics.log("request_body_progress", received_bytes=received)
            elif message["type"] == "http.disconnect":
                diagnostics.log("client_disconnected", received_bytes=received, last_stage=diagnostics.stage)
            return message

        async def send_with_diagnostics(message):
            nonlocal status, response_complete
            if message["type"] == "http.response.start":
                status = message["status"]
                response_headers = list(message.get("headers", ()))
                response_headers.append((b"x-nota-request-id", diagnostics.request_id.encode("ascii")))
                message = {**message, "headers": response_headers}
                diagnostics.log("response_started", status=status, last_stage=diagnostics.stage)
            await send(message)
            if message["type"] == "http.response.body" and not message.get("more_body", False):
                response_complete = True

        try:
            await self.app(scope, receive_with_diagnostics, send_with_diagnostics)
        except Exception as exc:
            diagnostics.error(exc)
            # Avoid letting a raw exception expose a filename or transcript in server logs.
            if status is None:
                await JSONResponse({"detail": "Errore interno. Riprova o comunica il riferimento."},
                                   status_code=500)(scope, receive, send_with_diagnostics)
            else:
                raise RuntimeError("Errore dopo l’avvio della risposta di Nota") from None
        finally:
            diagnostics.log("request_finished", status=status, response_complete=response_complete,
                            last_stage=diagnostics.stage, received_bytes=received)


class InvalidAudio(ValueError):
    pass


app = FastAPI(docs_url=None, redoc_url=None)
app.add_middleware(DiagnosticMiddleware)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


class Recording(BaseModel):
    name: str = Field(min_length=1, max_length=512)
    text: str = Field(min_length=1)


class ExportRequest(BaseModel):
    format: Literal["pdf", "docx"]
    recordings: Annotated[list[Recording], Field(min_length=1)]


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@cache
def get_model():
    from faster_whisper import WhisperModel

    return WhisperModel(
        os.getenv("WHISPER_MODEL", "small"),
        device="cpu",
        compute_type="int8",
        cpu_threads=int(os.getenv("WHISPER_CPU_THREADS", "0")),
    )


def audio_chunks(audio: BinaryIO) -> Iterator[tuple[np.ndarray, float | None]]:
    # Decode incrementally so long recordings do not become one large waveform.
    with av.open(audio, mode="r") as container:
        if not container.streams.audio:
            raise InvalidAudio("no_audio_stream")
        stream = container.streams.audio[0]
        if stream.duration and stream.time_base:
            total_seconds = float(stream.duration * stream.time_base)
        else:
            total_seconds = container.duration / av.time_base if container.duration else None
        resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
        fifo = av.AudioFifo()

        for frame in container.decode(audio=0):
            frame.pts = None
            for converted in resampler.resample(frame):
                fifo.write(converted)
                while fifo.samples >= CHUNK_SAMPLES:
                    yield fifo.read(CHUNK_SAMPLES).to_ndarray().ravel(), total_seconds

        for converted in resampler.resample(None):
            fifo.write(converted)
        while fifo.samples:
            yield fifo.read(min(fifo.samples, CHUNK_SAMPLES)).to_ndarray().ravel(), total_seconds


def transcription_events(audio: BinaryIO, diagnostics: RequestDiagnostics):
    phrases = []
    elapsed_audio = 0.0
    last_progress = -1
    diagnostics.log("model_lock_wait")
    yield {"phase": "waiting"}
    with model_lock, closing(audio_chunks(audio)) as chunks:
        diagnostics.log("model_lock_acquired")
        model = None
        count = 0
        while True:
            diagnostics.log("audio_decode_started", segment=count + 1)
            yield {"phase": "decoding", "segment": count + 1}
            try:
                chunk, total_seconds = next(chunks)
            except StopIteration:
                break
            count += 1
            if model is None:
                cached = get_model.cache_info().currsize > 0
                diagnostics.log("model_loading", cached=cached)
                yield {"phase": "model"}
                model = get_model()
                diagnostics.log("model_ready", cached=cached)

            seconds = len(chunk) / SAMPLE_RATE
            started = monotonic()
            diagnostics.log("segment_started", segment=count, audio_seconds=round(seconds, 3))
            yield {"phase": "transcribing", "segment": count}
            segments, _ = model.transcribe(chunk, language="it", task="transcribe", vad_filter=True)
            for segment in segments:
                phrase = segment.text.strip()
                if phrase:
                    phrases.append(phrase)
                if total_seconds and total_seconds > 0:
                    position = elapsed_audio + min(seconds, max(0, segment.end))
                    percent = min(99, int(100 * position / total_seconds))
                    if percent > last_progress:
                        last_progress = percent
                        yield {"phase": "transcribing", "segment": count, "percent": percent}
            elapsed_audio += seconds
            if total_seconds and total_seconds > 0:
                last_progress = max(last_progress, min(99, int(100 * elapsed_audio / total_seconds)))
                yield {"phase": "transcribing", "segment": count, "percent": last_progress}
            diagnostics.log("segment_finished", segment=count, audio_seconds=round(seconds, 3),
                            processing_ms=round((monotonic() - started) * 1000))
            del chunk, segments

    diagnostics.log("transcription_finished", segments=count, speech_detected=bool(phrases))
    yield {"text": "\n".join(phrases)}


def checked_transcription(audio: BinaryIO, diagnostics: RequestDiagnostics, allow_silence: bool):
    try:
        for event in transcription_events(audio, diagnostics):
            if "text" in event and not event["text"] and not allow_silence:
                diagnostics.log("upload_rejected", reason="no_speech", level=logging.WARNING)
                raise HTTPException(422, "Non è stato rilevato parlato in questo audio.")
            yield event
    except HTTPException:
        raise
    except (av.FFmpegError, InvalidAudio) as exc:
        diagnostics.error(exc)
        raise HTTPException(422, "Il file non contiene una traccia audio leggibile.") from exc
    except MemoryError as exc:
        diagnostics.error(exc)
        raise HTTPException(503, "Memoria insufficiente durante la trascrizione.") from exc
    except Exception as exc:
        diagnostics.error(exc)
        raise HTTPException(500, "Errore interno durante la trascrizione.") from exc


def stream_transcription(events):
    try:
        with closing(events):
            for event in events:
                yield json.dumps(event) + "\n"
    except HTTPException as exc:
        yield json.dumps({"error": exc.detail, "status": exc.status_code}) + "\n"


@app.post("/api/transcribe")
def transcribe(request: Request, file: UploadFile, allow_silence: bool = False, stream: bool = False):
    diagnostics = request.state.diagnostics
    extension = Path(file.filename or "").suffix.lower()
    supported = extension in AUDIO_EXTENSIONS
    diagnostics.log("upload_received", file_bytes=file.size, audio_format=extension if supported else "unknown")
    if not supported:
        diagnostics.log("upload_rejected", reason="unsupported_format", level=logging.WARNING)
        raise HTTPException(415, "Formato audio non supportato.")
    if not file.size:
        diagnostics.log("upload_rejected", reason="empty_file", level=logging.WARNING)
        raise HTTPException(422, "Il file audio è vuoto.")
    if file.size > MAX_AUDIO_BYTES:
        diagnostics.log("upload_rejected", reason="file_too_large", level=logging.WARNING)
        raise HTTPException(413, "La richiesta supera il limite di 250 MiB.")
    events = checked_transcription(file.file, diagnostics, allow_silence)
    if stream:
        return StreamingResponse(
            stream_transcription(events),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-store"},
        )
    with closing(events):
        for event in events:
            if "text" in event:
                return event


def transcript_paragraphs(text: str) -> Iterator[str]:
    """Flow transcription fragments together while preserving explicit paragraph breaks."""
    for block in split(r"\r?\n[^\S\n]*\r?\n", text):
        paragraph = []
        for word in block.split():
            paragraph.append(word)
            sentence_end = word.rstrip("\"'”’»)]").endswith((".", "!", "?", "…"))
            if len(paragraph) >= 140 or (len(paragraph) >= 75 and sentence_end):
                yield " ".join(paragraph)
                paragraph.clear()
        if paragraph:
            yield " ".join(paragraph)


@app.post("/api/export")
def export(request: ExportRequest):
    output = BytesIO()
    title = "Trascrizione delle lezioni"

    if request.format == "docx":
        document = Document()
        body_style = document.styles["Normal"].paragraph_format
        body_style.line_spacing = 1.25
        body_style.space_after = Pt(8)
        document.add_heading(title, 0)
        for number, recording in enumerate(request.recordings, 1):
            document.add_heading(f"{number}. {recording.name}", level=1)
            for paragraph in transcript_paragraphs(recording.text):
                document.add_paragraph(paragraph)
        document.save(output)
        media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    else:
        styles = getSampleStyleSheet()
        body_style = ParagraphStyle(
            "TranscriptBody", parent=styles["BodyText"], fontSize=11, leading=16, spaceAfter=8
        )
        sections = [Paragraph(title, styles["Title"])]
        for number, recording in enumerate(request.recordings, 1):
            sections.append(Paragraph(escape(f"{number}. {recording.name}"), styles["Heading2"]))
            for paragraph in transcript_paragraphs(recording.text):
                sections.append(Paragraph(escape(paragraph), body_style))
        SimpleDocTemplate(output, title=title, pagesize=A4).build(sections)
        media_type = "application/pdf"

    return Response(output.getvalue(), media_type=media_type, headers={
        "Content-Disposition": f'attachment; filename="trascrizione-lezioni.{request.format}"',
        "Cache-Control": "no-store",
    })
