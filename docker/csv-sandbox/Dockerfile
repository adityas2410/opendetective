FROM python:3.12-slim
RUN pip install --no-cache-dir pandas==2.3.3
RUN mkdir -p /evidence /app
COPY runner.py /app/runner.py
USER 65534:65534
ENTRYPOINT ["timeout", "--kill-after=2s", "35s", "python", "-I", "/app/runner.py"]
