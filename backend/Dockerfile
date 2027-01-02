FROM python:3.12-slim

WORKDIR /app

# Install system deps for psycopg2-binary and Pillow (libfribidi0 joins Hindi and Odia letters)
RUN apt-get update && apt-get install -y --no-install-recommends \
    libpq-dev \
    libfribidi0 \
    gcc \
    && rm -rf /var/lib/apt/lists/*

# Install Python deps first (layer cached unless requirements.txt changes)
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code
COPY . .

ENV PYTHONUNBUFFERED=1

EXPOSE 8000

# Migrate first; if migration fails the container exits and Render keeps the previous deploy live.
CMD python scripts/migrate.py && uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000} --workers 2
