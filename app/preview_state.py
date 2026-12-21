"""Paths and JSON IO shared by the publish and selection commands."""
import hashlib
import json
import os
from pathlib import Path
import time
import uuid

ROOT = Path(__file__).resolve().parent.parent
AGENTS = ROOT.parent.parent
PROJECT_DATA = AGENTS.parent / '.modeling'
DEFAULT_RUNTIME = (PROJECT_DATA / 'rhino-preview' if AGENTS.name == '.agents' and PROJECT_DATA.is_dir()
                   else ROOT / 'runtime')
RUNTIME = Path(os.environ.get('RHINO_PREVIEW_RUNTIME') or DEFAULT_RUNTIME).resolve()
STATE = RUNTIME / 'state'


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def write_json(path, value):
    temporary = path.with_name(f'{path.name}.{uuid.uuid4().hex}.tmp')
    try:
        temporary.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')
        for attempt in range(5):
            try:
                temporary.replace(path)
                return
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
    finally:
        temporary.unlink(missing_ok=True)


def source_signature(stat):
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def read_source(source, copy=None):
    """Hash the same byte stream copied for conversion, or verify the original."""
    digest = hashlib.sha256()
    with source.open('rb') as stream:
        before = source_signature(os.fstat(stream.fileno()))
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
            if copy is not None:
                copy.write(chunk)
        if before != source_signature(os.fstat(stream.fileno())):
            raise ValueError('源文件在读取时发生变化，请保存完成后重试')
    if before != source_signature(source.stat()):
        raise ValueError('源文件在读取时被替换，请重新发布')
    return digest.hexdigest()
