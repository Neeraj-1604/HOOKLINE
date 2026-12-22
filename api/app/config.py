from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    database_url: str
    api_key_salt: str
    events_rate_limit_per_minute: int = 60


settings = Settings()