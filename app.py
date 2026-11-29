import logging
import os
from functools import cache
from io import BytesIO
from pathlib import Path
from threading import Lock
from typing import Annotated, BinaryIO, Iterator, Literal
from xml.sax.saxutils import escape

import av
import numpy as np
from docx import Document
from fastapi import FastAPI, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate

STATIC = Path(__file__).resolve().parent / "static"
AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".webm", ".mp4"}
MAX_AUDIO_BYTES = 250 * 1024 * 1024
SAMPLE_RATE = 16_000
CHUNK_SAMPLES = 30 * 60 * SAMPLE_RATE
model_lock = Lock()
app = FastAPI(docs_url=None, redoc_url=None)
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


def audio_chunks(audio: BinaryIO) -> Iterator[np.ndarray]:
    # Decode incrementally so long recordings do not become one large waveform.
    with av.open(audio, mode="r") as container:
        if not container.streams.audio:
            raise ValueError("Il file non contiene una traccia audio.")
        resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
        fifo = av.AudioFifo()

        for frame in container.decode(audio=0):
            frame.pts = None
            for converted in resampler.resample(frame):
                fifo.write(converted)
                while fifo.samples >= CHUNK_SAMPLES:
                    yield fifo.read(CHUNK_SAMPLES).to_ndarray().ravel()

        for converted in resampler.resample(None):
            fifo.write(converted)
        while fifo.samples:
            yield fifo.read(min(fifo.samples, CHUNK_SAMPLES)).to_ndarray().ravel()


def transcribe_audio(audio: BinaryIO) -> str:
    phrases = []
    with model_lock:
        for chunk in audio_chunks(audio):
            segments, _ = get_model().transcribe(
                chunk, language="it", task="transcribe", vad_filter=True
            )
            phrases.extend(phrase for segment in segments if (phrase := segment.text.strip()))
    return "\n".join(phrases)


@app.post("/api/transcribe")
def transcribe(file: UploadFile, allow_silence: bool = False):
    if Path(file.filename or "").suffix.lower() not in AUDIO_EXTENSIONS:
        raise HTTPException(415, "Formato audio non supportato.")
    if not file.size:
        raise HTTPException(422, "Il file audio è vuoto.")
    if file.size > MAX_AUDIO_BYTES:
        raise HTTPException(413, "La richiesta supera il limite di 250 MiB.")
    try:
        text = transcribe_audio(file.file)
    except Exception as exc:
        logging.exception("Errore durante la trascrizione")
        raise HTTPException(422, "Trascrizione non riuscita. Verifica il file audio e riprova.") from exc
    if not text and not allow_silence:
        raise HTTPException(422, "Non è stato rilevato parlato in questo audio.")
    return {"text": text}


@app.post("/api/export")
def export(request: ExportRequest):
    output = BytesIO()
    title = "Trascrizione delle lezioni"

    if request.format == "docx":
        document = Document()
        document.add_heading(title, 0)
        for number, recording in enumerate(request.recordings, 1):
            document.add_heading(f"{number}. {recording.name}", level=1)
            for line in recording.text.splitlines():
                document.add_paragraph(line)
        document.save(output)
        media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    else:
        styles = getSampleStyleSheet()
        sections = [Paragraph(title, styles["Title"])]
        for number, recording in enumerate(request.recordings, 1):
            sections.append(Paragraph(escape(f"{number}. {recording.name}"), styles["Heading2"]))
            for line in recording.text.splitlines():
                sections.append(Paragraph(escape(line), styles["BodyText"]))
        SimpleDocTemplate(output, title=title, pagesize=A4).build(sections)
        media_type = "application/pdf"

    return Response(output.getvalue(), media_type=media_type, headers={
        "Content-Disposition": f'attachment; filename="trascrizione-lezioni.{request.format}"',
        "Cache-Control": "no-store",
    })
