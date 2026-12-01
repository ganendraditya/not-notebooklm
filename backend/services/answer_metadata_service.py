from datetime import timezone
from uuid import uuid4

from sqlalchemy.orm import Session

from database import AnswerGeneration, ChatMessage, commit_with_retry
from models import AnswerCompletionRequest, AnswerGenerationResponse


def new_answer_generation(selected_model: str | None) -> AnswerGenerationResponse:
    return AnswerGenerationResponse(id=str(uuid4()), selected_model=selected_model)


def format_answer_generation(generation: AnswerGeneration) -> AnswerGenerationResponse:
    result = AnswerGenerationResponse.model_validate(generation)
    # SQLite returns naive datetimes even for timezone-aware columns; stored instants are UTC.
    if result.completed_at is not None and result.completed_at.tzinfo is None:
        result.completed_at = result.completed_at.replace(tzinfo=timezone.utc)
    return result


def complete_answer_generation(
    db: Session, chat_id: str, generation_id: str, completion: AnswerCompletionRequest,
) -> AnswerGenerationResponse:
    generation = (
        db.query(AnswerGeneration).join(ChatMessage)
        .filter(AnswerGeneration.id == generation_id, ChatMessage.chat_id == chat_id,
                ChatMessage.role == "assistant")
        .first()
    )
    if generation is None:
        raise LookupError("Answer generation not found")

    # First acknowledgement wins, including retries and competing browser tabs.
    db.query(AnswerGeneration).filter(
        AnswerGeneration.id == generation_id,
        AnswerGeneration.completed_at.is_(None),
    ).update({
        AnswerGeneration.duration_ms: completion.duration_ms,
        AnswerGeneration.completed_at: completion.completed_at.astimezone(timezone.utc),
    }, synchronize_session=False)
    commit_with_retry(db)
    db.refresh(generation)
    return format_answer_generation(generation)
