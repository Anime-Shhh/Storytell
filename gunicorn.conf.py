# Loaded automatically by `gunicorn app:app` (Render's start command).
# Threads let one free-tier instance stream several answers at once.
import os

bind = f"0.0.0.0:{os.environ.get('PORT', '8000')}"
workers = 1
worker_class = "gthread"
threads = int(os.environ.get("GUNICORN_THREADS", "16"))
timeout = 120
accesslog = "-"
