import json
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import database
import models
from database import AnswerGeneration, Base, ChatMessage, ChatSession
from routers import chats, messages
from services.answer_metadata_service import complete_answer_generation, new_answer_generation
from services.chat_message_service import add_assistant_message


@pytest.fixture
def fixture_db(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

    @event.listens_for(engine, "connect")
    def foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", factory)
    with factory() as db:
        db.add_all([ChatSession(id="one", model="fixture-model-a"), ChatSession(id="two")])
        db.commit()
        yield db
    engine.dispose()


@pytest.fixture
def client(fixture_db, monkeypatch):
    app = FastAPI()
    app.include_router(messages.router)
    app.include_router(chats.router)
    def request_db():
        with database.SessionLocal() as db:
            yield db

    app.dependency_overrides[database.get_db] = request_db
    monkeypatch.setattr(messages.rag, "query_chat", AsyncMock(return_value="Synthetic answer"))
    monkeypatch.setattr(messages.rag, "generate_chat_title", AsyncMock(return_value=None))
    monkeypatch.setattr("services.highlight_service.auto_ground_response_citations", AsyncMock())
    monkeypatch.setattr("services.memory_service.extract_and_reconcile_research_memory", AsyncMock())
    with TestClient(app) as test_client:
        yield test_client


def completion(**overrides):
    return {"duration_ms": 14321, "completed_at": "2026-11-04T14:03:12+07:00", **overrides}


def done(response):
    assert response.status_code == 200
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert not any(item.get("type") == "error" for item in events), events
    return next(item["message"] for item in events if item.get("type") == "done")


def test_completion_round_trip_and_first_acknowledgement_wins(client, fixture_db):
    answer = done(client.post("/chats/one/message_stream", json={"message": "Fixture prompt"}))
    generation = answer["generations"][0]
    assert generation["selected_model"] == "fixture-model-a"
    assert generation["duration_ms"] is None
    url = f'/chats/one/generations/{generation["id"]}/completion'
    response = client.put(url, json=completion())
    assert response.status_code == 200
    assert response.json()["completed_at"] == "2026-11-04T07:03:12Z"
    assert client.put(url, json=completion(duration_ms=99999)).json() == response.json()

    fixture_db.expire_all()
    history = client.get("/chats/one").json()["messages"]
    assert history[-1]["generations"] == [response.json()]
    assert history[0]["generations"] == []
    assert client.put(url.replace("/one/", "/two/"), json=completion()).status_code == 404


def test_legacy_answers_and_variant_metadata_stay_independent(client, fixture_db):
    user = ChatMessage(chat_id="one", role="user", content="Prompt")
    fixture_db.add(user)
    legacy = add_assistant_message(fixture_db, "one", "Legacy answer")
    fixture_db.commit()
    assert client.get("/chats/one").json()["messages"][-1]["generations"] == []

    regenerated = done(client.post("/chats/one/regenerate_stream", json={"message_index": 1}))
    assert regenerated["variants"] == ["Legacy answer", "Synthetic answer"]
    generation = regenerated["generations"][0]
    assert generation["variant_index"] == 1
    client.put(f'/chats/one/generations/{generation["id"]}/completion', json=completion())
    client.put("/chats/one/select_variant", json={"message_index": 1, "variant_index": 0})
    history = client.get("/chats/one").json()["messages"][-1]
    assert history["active_variant_index"] == 0
    assert history["content"] == "Legacy answer"
    assert history["generations"][0]["variant_index"] == 1

    fixture_db.refresh(legacy)
    fixture_db.delete(legacy)
    fixture_db.commit()
    assert fixture_db.query(AnswerGeneration).count() == 0


def test_edit_removes_descendant_metadata_and_gets_new_snapshot(client, fixture_db):
    first = done(client.post("/chats/one/message_stream", json={"message": "Old prompt"}))
    old_id = first["generations"][0]["id"]
    fixture_db.get(ChatSession, "one").model = "fixture-model-b"
    fixture_db.commit()
    edited = done(client.post("/chats/one/edit_message_stream", json={"message_index": 0, "message": "Edited prompt"}))
    generation = edited["generations"][0]
    assert generation["id"] != old_id
    assert generation["selected_model"] == "fixture-model-b"
    assert fixture_db.get(AnswerGeneration, old_id) is None
    assert client.put(f"/chats/one/generations/{old_id}/completion", json=completion()).status_code == 404


def test_regeneration_preserves_completed_metadata_for_each_model(client, fixture_db):
    first = done(client.post("/chats/one/message_stream", json={"message": "Prompt"}))
    first_id = first["generations"][0]["id"]
    client.put(f"/chats/one/generations/{first_id}/completion", json=completion())
    fixture_db.get(ChatSession, "one").model = "fixture-model-b"
    fixture_db.commit()
    regenerated = done(client.post("/chats/one/regenerate_stream", json={"message_index": 1}))
    assert [item["selected_model"] for item in regenerated["generations"]] == ["fixture-model-a", "fixture-model-b"]
    assert regenerated["generations"][0]["duration_ms"] == 14321
    second_id = regenerated["generations"][1]["id"]
    client.put(f"/chats/one/generations/{second_id}/completion", json=completion(duration_ms=900))
    client.put("/chats/one/select_variant", json={"message_index": 1, "variant_index": 0})
    history = client.get("/chats/one").json()["messages"][-1]
    assert [item["duration_ms"] for item in history["generations"]] == [14321, 900]
    assert history["active_variant_index"] == 0


def test_deterministic_source_reply_persists_metadata_without_claiming_model_execution(fixture_db):
    from services.source_rename_service import persist_source_rename_reply

    generation = new_answer_generation("selected-model-only")
    persist_source_rename_reply(fixture_db, "one", "Which source?", generation=generation)
    stored = fixture_db.get(AnswerGeneration, generation.id)
    assert stored.selected_model == "selected-model-only"
    assert stored.completed_at is None
    assert stored.message.content == "Which source?"


def test_regeneration_truncation_cascades_descendant_metadata(client, fixture_db):
    done(client.post("/chats/one/message_stream", json={"message": "First prompt"}))
    descendant = done(client.post("/chats/one/message_stream", json={"message": "Second prompt"}))
    descendant_id = descendant["generations"][0]["id"]
    assert fixture_db.get(AnswerGeneration, descendant_id) is not None
    done(client.post("/chats/one/regenerate_stream", json={"message_index": 1}))
    fixture_db.expire_all()
    assert fixture_db.get(AnswerGeneration, descendant_id) is None
    assert fixture_db.query(ChatMessage).count() == 2


def test_failed_generation_does_not_persist_completed_metadata(client, fixture_db, monkeypatch):
    monkeypatch.setattr(messages.rag, "query_chat", AsyncMock(side_effect=RuntimeError("Synthetic failure")))
    response = client.post("/chats/one/message_stream", json={"message": "Fixture prompt"})
    assert '"type": "error"' in response.text
    assert '"type": "done"' not in response.text
    assert fixture_db.query(AnswerGeneration).count() == 0


def test_model_snapshot_does_not_follow_picker_changes(client, fixture_db, monkeypatch):
    async def change_model(*_, **__):
        fixture_db.get(ChatSession, "one").model = "different-model"
        fixture_db.commit()
        return "Synthetic answer"

    monkeypatch.setattr(messages.rag, "query_chat", change_model)
    result = done(client.post("/chats/one/message_stream", json={"message": "Fixture prompt"}))
    assert result["generations"][0]["selected_model"] == "fixture-model-a"


@pytest.mark.parametrize("payload", [
    completion(duration_ms=-1), completion(duration_ms=True), completion(duration_ms=1.5),
    completion(duration_ms=604800001), completion(completed_at="2026-11-04T00:00:00"),
    completion(completed_at="invalid"), completion(selected_model="forged"),
])
def test_completion_contract_rejects_invalid_or_forged_metadata(payload):
    with pytest.raises(ValidationError):
        models.AnswerCompletionRequest.model_validate(payload)


def test_additive_table_creation_preserves_legacy_content(fixture_db):
    add_assistant_message(fixture_db, "one", "Legacy content")
    fixture_db.commit()
    engine = fixture_db.get_bind()
    AnswerGeneration.__table__.drop(engine)
    Base.metadata.create_all(engine)
    assert fixture_db.execute(text("SELECT content FROM chat_messages")).scalar_one() == "Legacy content"
    assert fixture_db.query(AnswerGeneration).count() == 0


def test_unknown_generation_does_not_write_metadata(fixture_db):
    with pytest.raises(LookupError):
        complete_answer_generation(fixture_db, "one", "missing", models.AnswerCompletionRequest.model_validate(completion()))
    assert fixture_db.query(AnswerGeneration).count() == 0


def test_rollback_covers_answer_and_metadata(fixture_db):
    generation = new_answer_generation("fixture-model")
    add_assistant_message(fixture_db, "one", "Uncommitted answer", generation=generation)
    fixture_db.flush()
    fixture_db.rollback()
    assert fixture_db.query(ChatMessage).count() == 0
    assert fixture_db.query(AnswerGeneration).count() == 0


def test_utc_history_for_sqlite_naive_datetime(fixture_db):
    generation = new_answer_generation(None)
    message = add_assistant_message(fixture_db, "one", "Answer", generation=generation)
    message.generations[0].completed_at = datetime(2026, 11, 4, 8, 9, tzinfo=timezone.utc)
    message.generations[0].duration_ms = 0
    fixture_db.commit()
    fixture_db.expire_all()
    output = chats.format_chat_message_responses([message])[0].generations[0]
    assert output.completed_at.utcoffset().total_seconds() == 0
    assert output.duration_ms == 0
