"""Shared configuration loader for the TransitView realtime collector."""
from functools import lru_cache
import json
import os
from pathlib import Path


def resolve_config_path(explicit_path: str | Path | None = None) -> Path:
    if explicit_path:
        return Path(explicit_path)
    env_path = os.environ.get('TRANSITVIEW_CONFIG_PATH')
    if env_path:
        return Path(env_path)
    here = Path(__file__).resolve().parent
    for candidate in (here.parent / 'transitview.config.json', here / 'transitview.config.json', Path.cwd() / 'transitview.config.json'):
        if candidate.is_file():
            return candidate
    raise FileNotFoundError('Could not locate transitview.config.json')


@lru_cache(maxsize=1)
def load_config() -> dict:
    with resolve_config_path().open('r', encoding='utf-8') as f:
        return json.load(f)


CONFIG = load_config()
