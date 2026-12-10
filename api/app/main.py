from fastapi import FastAPI

app = FastAPI(title="Hookline API")


@app.get("/health")
def health():
    return {"status": "ok"}