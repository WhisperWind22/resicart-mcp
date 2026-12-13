# Build the HTTP runtime image from this repository checkout.
# This image has no Playwright, Chromium or Node.js dependency.
FROM docker.io/library/python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 HOME=/tmp OZON_CACHE_DIR=/tmp/ozon-mcp
WORKDIR /app
COPY pyproject.toml README.md LICENSE ./
COPY src ./src
COPY probe_http.py ./probe_http.py
ARG LOCALCART_VISION=0
RUN if [ "$LOCALCART_VISION" = 1 ]; then python -m pip install ".[vision]"; else python -m pip install .; fi && \
    python -c "import importlib.util; assert importlib.util.find_spec('playwright') is None"
USER 10001:10001
CMD ["ozon-mcp"]
