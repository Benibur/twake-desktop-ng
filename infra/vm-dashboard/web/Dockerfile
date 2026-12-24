# Web part of the VM dashboard: stdlib Python, no dependency. No Docker socket, no SSH key, no secret inside.
FROM python:3.13-alpine
WORKDIR /app
COPY server.py actions.json ./
COPY static ./static
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python3", "-I", "server.py"]
