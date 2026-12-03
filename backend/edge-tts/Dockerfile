# Tiny sidecar: Microsoft Edge "Read aloud" voices (edge-tts) for B0SS's
# server voice. Internal only (no published port); the API calls it at
# http://edge-tts:5050. ~30-40 MB RAM.
FROM python:3.12-alpine
RUN pip install --no-cache-dir edge-tts==7.4.2
COPY server.py /app/server.py
USER nobody
EXPOSE 5050
CMD ["python", "-u", "/app/server.py"]
