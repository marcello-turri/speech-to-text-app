import hashlib
import json
import logging
import os
from collections import OrderedDict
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
from fastapi import FastAPI, Form, HTTPException, Request, UploadFile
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
# The browser sends pieces of a couple of minutes. These limits only stop
# requests that would make a single response slow again.
MAX_PIECE_BYTES = 32 * 1024 * 1024
MAX_PIECE_SECONDS = 10 * 60
PIECE_FORMATS = {"auto": None, "adts": "aac", "mp3": "mp3", "wav": "wav"}
# Compact copy returned by /api/convert for formats the browser cannot split.
CONVERTED_BIT_RATE = 32_000
VAD_WINDOW = 512
SILENCE_PROBABILITY = 0.3
MIN_PAUSE_SAMPLES = SAMPLE_RATE // 4
ENERGY_FRAME = SAMPLE_RATE // 50
RESULT_CACHE_SIZE = 16
NO_CACHE = {"Cache-Control": "no-cache"}
model_lock = Lock()
results_lock = Lock()
results: OrderedDict[str, dict] = OrderedDict()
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
        if scope["type"] != "http" or scope["method"] != "POST" or not path.startswith("/api/"):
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


class PieceTooLong(ValueError):
    pass


class StaticAssets(StaticFiles):
    def file_response(self, *args, **kwargs):
        # Revalidate on every visit so a new deployment reaches open browsers at once.
        response = super().file_response(*args, **kwargs)
        response.headers.update(NO_CACHE)
        return response


app = FastAPI(docs_url=None, redoc_url=None)
app.add_middleware(DiagnosticMiddleware)
app.mount("/static", StaticAssets(directory=STATIC), name="static")


class Recording(BaseModel):
    name: str = Field(min_length=1, max_length=512)
    text: str = Field(min_length=1)


class ExportRequest(BaseModel):
    format: Literal["pdf", "docx"]
    recordings: Annotated[list[Recording], Field(min_length=1)]


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html", headers=NO_CACHE)


@cache
def get_model():
    from faster_whisper import WhisperModel

    return WhisperModel(
        os.getenv("WHISPER_MODEL", "small"),
        device="cpu",
        compute_type="int8",
        cpu_threads=int(os.getenv("WHISPER_CPU_THREADS", "0")),
    )


def decoded_frames(container) -> Iterator[av.AudioFrame]:
    if not container.streams.audio:
        raise InvalidAudio("no_audio_stream")
    for packet in container.demux(container.streams.audio[0]):
        try:
            frames = packet.decode()
        except av.error.InvalidDataError:
            # A piece starts in the middle of a stream: its first frame may lack
            # the data that precedes it. The browser sends that part as `skip`.
            continue
        yield from frames


def decode_piece(audio: BinaryIO, container_format: str | None, skip: float) -> np.ndarray:
    resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
    chunks = []
    samples = 0
    first_time = None
    with av.open(audio, mode="r", format=container_format, metadata_errors="ignore") as container:
        for frame in decoded_frames(container):
            if first_time is None and frame.time is not None:
                first_time = max(0.0, frame.time)
            frame.pts = None
            for converted in resampler.resample(frame):
                chunks.append(converted.to_ndarray().ravel())
                samples += chunks[-1].size
            if samples > MAX_PIECE_SECONDS * SAMPLE_RATE:
                raise PieceTooLong
        for converted in resampler.resample(None):
            chunks.append(converted.to_ndarray().ravel())
    waveform = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
    # Align with the browser's timeline even if the decoder dropped a first frame.
    return waveform[max(0, round((skip - (first_time or 0.0)) * SAMPLE_RATE)):]


def quietest_point(audio: np.ndarray, start: int, end: int) -> int:
    start, end = max(0, start), min(len(audio), end)
    frames = (end - start) // ENERGY_FRAME
    if frames <= 0:
        return min(max(start, 1), len(audio))
    energy = np.square(audio[start:start + frames * ENERGY_FRAME].reshape(frames, ENERGY_FRAME)).mean(axis=1)
    return start + int(np.argmin(energy)) * ENERGY_FRAME + ENERGY_FRAME // 2


def choose_cut(audio: np.ndarray, target: int) -> int:
    """Return where this request stops: a pause near target, so no word is split."""
    length = len(audio)
    if length <= target:
        return length
    from faster_whisper.vad import get_vad_model

    minimum = target // 2
    probabilities = get_vad_model()(np.pad(audio, (0, -length % VAD_WINDOW))).ravel()
    silent = np.concatenate(([0], (probabilities < SILENCE_PROBABILITY).astype(np.int8), [0]))
    edges = np.flatnonzero(np.diff(silent))
    best = None
    for first, last in zip(edges[::2], edges[1::2]):
        start, end = int(first) * VAD_WINDOW, min(int(last) * VAD_WINDOW, length)
        if end - start < MIN_PAUSE_SAMPLES or end <= minimum:
            continue
        point = min(max(target, start, minimum), end)
        # Prefer the closest pause, with a bonus for longer ones (sentence ends).
        score = (abs(point - target) - 2 * min(end - start, 3 * SAMPLE_RATE // 2)) / SAMPLE_RATE
        if best is None or score < best[0]:
            best = (score, start, end, point)
    if best is None:
        return quietest_point(audio, max(minimum, target - 10 * SAMPLE_RATE), length)
    _, start, end, point = best
    return quietest_point(audio, max(start, point - SAMPLE_RATE), min(end, point + SAMPLE_RATE))


def upload_digest(upload: UploadFile, *fields) -> str:
    digest = hashlib.sha256(json.dumps(fields).encode())
    upload.file.seek(0)
    for block in iter(lambda: upload.file.read(1024 * 1024), b""):
        digest.update(block)
    upload.file.seek(0)
    return digest.hexdigest()


def cached_result(key: str):
    with results_lock:
        if key in results:
            results.move_to_end(key)
            return results[key]
    return None


def remember_result(key: str, result: dict):
    with results_lock:
        results[key] = result
        results.move_to_end(key)
        while len(results) > RESULT_CACHE_SIZE:
            results.popitem(last=False)


@app.post("/api/segment")
def transcribe_piece(
    request: Request,
    file: UploadFile,
    kind: Annotated[str, Form()] = "auto",
    skip: Annotated[float, Form(ge=0, le=10)] = 0.0,
    target: Annotated[float | None, Form(ge=1, le=MAX_PIECE_SECONDS)] = None,
    prompt: Annotated[str, Form(max_length=2000)] = "",
):
    """Transcribe one short piece of a recording.

    Without `target` the whole piece is transcribed. With `target` (seconds)
    the transcription stops at a pause near that point and `consumed` tells the
    browser where the next piece starts. Each request is independent, so a
    dropped connection only costs this piece.
    """
    diagnostics = request.state.diagnostics
    diagnostics.log("upload_received", file_bytes=file.size, audio_format=kind if kind in PIECE_FORMATS else "unknown",
                    final=target is None)
    if kind not in PIECE_FORMATS:
        raise HTTPException(422, "Formato del segmento non supportato.")
    if not file.size:
        raise HTTPException(422, "Il segmento audio è vuoto.")
    if file.size > MAX_PIECE_BYTES:
        raise HTTPException(413, "Il segmento supera il limite di 32 MiB.")

    key = upload_digest(file, kind, skip, target, prompt)
    if result := cached_result(key):
        diagnostics.log("result_reused")
        return result

    try:
        audio = decode_piece(file.file, PIECE_FORMATS[kind], skip)
    except PieceTooLong as exc:
        diagnostics.log("upload_rejected", reason="piece_too_long", level=logging.WARNING)
        raise HTTPException(413, "Il segmento è troppo lungo.") from exc
    except (av.FFmpegError, InvalidAudio, UnicodeDecodeError) as exc:
        diagnostics.error(exc)
        raise HTTPException(422, "Il file non contiene una traccia audio leggibile.") from exc
    finally:
        file.file.close()
    diagnostics.log("audio_decoded", audio_seconds=round(len(audio) / SAMPLE_RATE, 3))

    diagnostics.log("model_lock_wait")
    with model_lock:
        diagnostics.log("model_lock_acquired")
        # A retry can arrive while the first attempt is still running.
        if result := cached_result(key):
            diagnostics.log("result_reused")
            return result
        started = monotonic()
        cut = len(audio) if target is None else choose_cut(audio, round(target * SAMPLE_RATE))
        phrases = []
        if cut:
            model = get_model()
            diagnostics.log("segment_started", audio_seconds=round(cut / SAMPLE_RATE, 3))
            segments, _ = model.transcribe(
                audio[:cut], language="it", task="transcribe", vad_filter=True,
                initial_prompt=prompt.strip() or None,
            )
            phrases = [phrase for segment in segments if (phrase := segment.text.strip())]
        processing_ms = round((monotonic() - started) * 1000)
        diagnostics.log("segment_finished", audio_seconds=round(cut / SAMPLE_RATE, 3),
                        processing_ms=processing_ms, speech_detected=bool(phrases))
        result = {
            "text": "\n".join(phrases),
            "consumed": cut / SAMPLE_RATE,
            "processing_ms": processing_ms,
        }
        remember_result(key, result)
    return result


def compact_audio(source: BinaryIO) -> tuple[bytes, float]:
    """Re-encode any readable audio as small mono AAC that the browser can split."""
    output = BytesIO()
    samples = 0
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=SAMPLE_RATE)
    with av.open(source, mode="r", metadata_errors="ignore") as container, \
            av.open(output, mode="w", format="adts") as target:
        stream = target.add_stream("aac", rate=SAMPLE_RATE, layout="mono")
        stream.bit_rate = CONVERTED_BIT_RATE
        for frame in decoded_frames(container):
            frame.pts = None
            for converted in resampler.resample(frame):
                samples += converted.samples
                target.mux(stream.encode(converted))
        for converted in resampler.resample(None):
            samples += converted.samples
            target.mux(stream.encode(converted))
        target.mux(stream.encode(None))
    if not samples:
        raise InvalidAudio("no_samples")
    return output.getvalue(), samples / SAMPLE_RATE


@app.post("/api/convert")
def convert(request: Request, file: UploadFile):
    diagnostics = request.state.diagnostics
    extension = Path(file.filename or "").suffix.lower()
    supported = extension in AUDIO_EXTENSIONS
    diagnostics.log("upload_received", file_bytes=file.size, audio_format=extension if supported else "unknown")
    if not supported:
        raise HTTPException(415, "Formato audio non supportato.")
    if not file.size:
        raise HTTPException(422, "Il file audio è vuoto.")
    if file.size > MAX_AUDIO_BYTES:
        raise HTTPException(413, "La richiesta supera il limite di 250 MiB.")
    try:
        data, seconds = compact_audio(file.file)
    except (av.FFmpegError, InvalidAudio, UnicodeDecodeError) as exc:
        diagnostics.error(exc)
        raise HTTPException(422, "Il file non contiene una traccia audio leggibile.") from exc
    except MemoryError as exc:
        diagnostics.error(exc)
        raise HTTPException(503, "Memoria insufficiente durante la conversione.") from exc
    finally:
        file.file.close()
    diagnostics.log("audio_converted", audio_seconds=round(seconds, 3), output_bytes=len(data))
    # Streamed, so the response is not subject to a buffered response size limit.
    chunks = (data[start:start + 1024 * 1024] for start in range(0, len(data), 1024 * 1024))
    return StreamingResponse(chunks, media_type="audio/aac", headers={"Cache-Control": "no-store"})


@app.post("/api/transcribe")
async def outdated_client(request: Request):
    # Pages opened before the update still call the old endpoint. Read the
    # upload first so the browser receives the answer instead of a reset.
    async for _ in request.stream():
        pass
    raise HTTPException(410, "Nota è stata aggiornata: ricarica la pagina e premi di nuovo «Trascrivi e scarica».")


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
