import json
import asyncio
import logging
from dataclasses import asdict
from typing import List
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from database import AnswerGeneration, get_db, ChatSession, ChatMessage, commit_with_retry, get_utc_now
from utils.streaming import create_sse_stream_response, SSEStreamEmitter
from rag.pipelines.source_rename_pipeline import SourceRenameCommand, SourceRenameReply
from services.chat_message_service import add_assistant_message
from services.answer_metadata_service import complete_answer_generation, format_answer_generation, new_answer_generation
from services.source_rename_service import persist_chat_source_rename, persist_source_rename_reply
import models
import rag

router = APIRouter(tags=["messages"])
logger = logging.getLogger("uvicorn.error")


def extract_chat_history_from_db_messages(messages: List[ChatMessage]) -> List[dict]:
    """Single Source of Truth: Converts ORM ChatMessage instances to standard history dicts."""
    history = []
    for msg in messages:
        item = {"role": msg.role, "content": msg.content or ""}
        if getattr(msg, "attachments_json", None):
            try:
                atts = json.loads(msg.attachments_json)
                if atts:
                    item["attachments"] = atts
            except Exception:
                pass
        history.append(item)
    return history


def save_stream_assistant_response(
    chat_id: str, resp_text: str, *, generation: models.AnswerGenerationResponse | None = None,
) -> None:
    """Single Source of Truth: Persists newly streamed assistant response with default variant."""
    from database import SessionLocal
    bg_db = SessionLocal()
    try:
        add_assistant_message(bg_db, chat_id, resp_text, generation=generation)
        commit_with_retry(bg_db)
    finally:
        bg_db.close()

    # Automatically trigger Fast LLM background grounding worker
    # This pre-finds and locks exact verbatim evidence sentences into SQLite citation_highlights table
    try:
        from services.highlight_service import auto_ground_response_citations
        asyncio.create_task(auto_ground_response_citations(chat_id, resp_text))
    except Exception as e:
        logger.debug(f"[Auto-Ground Trigger Warning]: {e}")


def persist_rag_response(
    chat_id: str,
    response: str | SourceRenameReply | SourceRenameCommand,
    *,
    persist_text_response: bool = True,
    generation: models.AnswerGenerationResponse | None = None,
):
    if isinstance(response, SourceRenameReply):
        if not persist_text_response:
            return response.response, None

        from database import SessionLocal

        db = SessionLocal()
        try:
            return persist_source_rename_reply(db, chat_id, response.response, generation=generation), None
        finally:
            db.close()

    if not isinstance(response, SourceRenameCommand):
        if persist_text_response:
            save_stream_assistant_response(chat_id, response, generation=generation)
        return response, None

    if not persist_text_response:
        raise ValueError("Source changes cannot be replayed while regenerating a response.")

    from database import SessionLocal

    db = SessionLocal()
    try:
        result = persist_chat_source_rename(
            db,
            chat_id=response.chat_id,
            doc_id=response.doc_id,
            source_number=response.source_number,
            expected_title=response.expected_title,
            previous_title=response.previous_title,
            new_title=response.new_title,
            success_response=response.success_response,
            conflict_response=response.conflict_response,
            unchanged_response=response.unchanged_response,
            generation=generation,
        )
        return result.response, asdict(result.event) if result.event else None
    finally:
        db.close()


async def emit_source_rename_event(emitter: SSEStreamEmitter, event: dict | None) -> None:
    if event:
        await emitter.emit_event({"type": "source_renamed", **event})


def snapshot_answer_generation(chat: ChatSession) -> models.AnswerGenerationResponse:
    from rag.llm_factory import _resolve_tier_credentials

    selected_model = (chat.model or "").strip() or _resolve_tier_credentials()[2]
    return new_answer_generation(selected_model)


@router.put("/chats/{chat_id}/generations/{generation_id}/completion", response_model=models.AnswerGenerationResponse)
def acknowledge_answer_completion(
    chat_id: str, generation_id: str, completion: models.AnswerCompletionRequest,
    db: Session = Depends(get_db),
):
    try:
        return complete_answer_generation(db, chat_id, generation_id, completion)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/chats/{chat_id}/message/stream")
@router.post("/chats/{chat_id}/message_stream")
async def send_message_stream(chat_id: str, query: models.ChatQuery, db: Session = Depends(get_db)):
    chat = db.query(ChatSession).filter(ChatSession.id == chat_id).first()
    if not chat:
        raise HTTPException(status_code=404, detail="Chat not found")
    generation = snapshot_answer_generation(chat)
        
    attachments_str = None
    if query.attachments:
        attachments_str = json.dumps([a.dict() for a in query.attachments])

    user_msg = ChatMessage(
        chat_id=chat_id, 
        role="user", 
        content=query.message,
        attachments_json=attachments_str
    )
    db.add(user_msg)
    chat.updated_at = get_utc_now()
    commit_with_retry(db)
    
    all_msgs = db.query(ChatMessage).filter(ChatMessage.chat_id == chat_id).order_by(ChatMessage.created_at.asc()).all()
    chat_history = extract_chat_history_from_db_messages(all_msgs)
    
    # Check if chat is still using default/raw initial title and needs smart AI naming
    is_initial_chat_state = (
        len(all_msgs) <= 2
        or chat.title in ("New Chat", "New Research", "")
        or (chat.title and chat.title.startswith("New session"))
        or (chat.title and chat.title.endswith("..."))
    )
    
    async def stream_worker(emitter: SSEStreamEmitter):
        title_task = None
        buffered_tokens: list[str] = []
        title_task_started = False

        async def intercepted_delta(token: str):
            nonlocal title_task, title_task_started
            # Forward token delta to frontend immediately (zero latency)
            await emitter.emit_delta(token)

            if is_initial_chat_state and not title_task_started:
                buffered_tokens.append(token)
                accumulated_text = "".join(buffered_tokens)
                # Once draft has at least 30 chars or 6 words, spawn background title generation
                if len(accumulated_text) >= 30 or len(accumulated_text.split()) >= 6:
                    title_task_started = True
                    draft_snippet = accumulated_text[:300]

                    async def run_smart_title_gen():
                        try:
                            ai_title = await rag.generate_chat_title(query.message, assistant_response=draft_snippet)
                            if ai_title:
                                from database import SessionLocal
                                t_db = SessionLocal()
                                try:
                                    t_chat = t_db.query(ChatSession).filter(ChatSession.id == chat_id).first()
                                    if t_chat:
                                        t_chat.title = ai_title
                                        commit_with_retry(t_db)
                                finally:
                                    t_db.close()
                                await emitter.emit_event({"type": "title_update", "title": ai_title, "chat_id": chat_id})
                        except Exception as title_err:
                            logger.debug(f"[Title Update Error]: {title_err}")

                    title_task = asyncio.create_task(run_smart_title_gen())

        # Main response generation (streaming smoothly to user)
        rag_response = await rag.query_chat(
            chat_id, 
            query.message, 
            chat_history=chat_history, 
            status_callback=emitter.emit_status,
            delta_callback=intercepted_delta,
            reset_callback=emitter.emit_clear_delta,
            source_snapshot=query.source_snapshot,
        )

        is_source_rename = isinstance(rag_response, (SourceRenameReply, SourceRenameCommand))
        resp_text, source_rename_event = persist_rag_response(chat_id, rag_response, generation=generation)
        await emit_source_rename_event(emitter, source_rename_event)

        # Fallback if response was very short (< 80 chars) and title task hasn't started yet
        if is_initial_chat_state and not title_task_started:
            title_task_started = True
            async def run_short_title_gen():
                try:
                    ai_title = await rag.generate_chat_title(query.message, assistant_response=resp_text)
                    if ai_title:
                        from database import SessionLocal
                        t_db = SessionLocal()
                        try:
                            t_chat = t_db.query(ChatSession).filter(ChatSession.id == chat_id).first()
                            if t_chat:
                                t_chat.title = ai_title
                                commit_with_retry(t_db)
                        finally:
                            t_db.close()
                        await emitter.emit_event({"type": "title_update", "title": ai_title, "chat_id": chat_id})
                except Exception as title_err:
                    logger.debug(f"[Title Update Error]: {title_err}")

            title_task = asyncio.create_task(run_short_title_gen())

        # Asynchronous background memory extraction & contradiction reconciliation (Issue #11)
        if not is_source_rename:
            try:
                async def run_bg_memory_extraction():
                    from database import SessionLocal
                    m_db = SessionLocal()
                    try:
                        from services.memory_service import extract_and_reconcile_research_memory
                        await extract_and_reconcile_research_memory(chat_id, query.message, m_db, resp_text)
                    except Exception as m_err:
                        logger.debug(f"[Memory Extraction Background Task Error]: {m_err}")
                    finally:
                        m_db.close()

                asyncio.create_task(run_bg_memory_extraction())
            except Exception:
                pass

        # Wait for title task if still running so title_update event is pushed into SSE stream before done event
        if title_task and not title_task.done():
            try:
                await asyncio.wait_for(asyncio.shield(title_task), timeout=2.5)
            except Exception:
                pass

        # Emit done event to finalize assistant message and release stream
        await emitter.emit_done(
            final_text=resp_text,
            message_payload={
                "role": "assistant",
                "content": resp_text,
                "created_at": get_utc_now().isoformat(),
                "variants": [resp_text],
                "active_variant_index": 0,
                "generations": [generation.model_dump(mode="json")],
            }
        )

    return create_sse_stream_response(stream_worker)


@router.put("/chats/{chat_id}/edit_message/stream")
@router.put("/chats/{chat_id}/edit_message_stream")
@router.post("/chats/{chat_id}/edit_message_stream")
async def edit_message_stream(chat_id: str, req: models.EditMessageRequest, db: Session = Depends(get_db)):
    chat = db.query(ChatSession).filter(ChatSession.id == chat_id).first()
    if not chat:
        raise HTTPException(status_code=404, detail="Chat not found")
    generation = snapshot_answer_generation(chat)
        
    all_msgs = (
        db.query(ChatMessage)
        .filter(ChatMessage.chat_id == chat_id)
        .order_by(ChatMessage.created_at.asc(), ChatMessage.id.asc())
        .all()
    )
    if not all_msgs:
        raise HTTPException(status_code=400, detail="No messages found in this chat session")
        
    target_idx = req.message_index
    if target_idx < 0:
        target_idx = 0
    elif target_idx >= len(all_msgs):
        target_idx = len(all_msgs) - 1

    target_msg = all_msgs[target_idx]
    if target_msg.role != "user":
        # Gracefully resolve to the intended user message to prevent index drift errors
        user_indices = [i for i, m in enumerate(all_msgs) if m.role == "user"]
        if not user_indices:
            raise HTTPException(status_code=400, detail="Only user messages can be edited")
        target_idx = min(user_indices, key=lambda i: abs(i - target_idx))
        target_msg = all_msgs[target_idx]

    target_msg.content = req.message
    for msg_to_del in all_msgs[target_idx + 1:]:
        db.delete(msg_to_del)
        
    chat.updated_at = get_utc_now()
    commit_with_retry(db)
    
    truncated_history = extract_chat_history_from_db_messages(all_msgs[:target_idx + 1])
    
    async def stream_worker(emitter: SSEStreamEmitter):
        rag_response = await rag.query_chat(
            chat_id, 
            req.message, 
            chat_history=truncated_history, 
            status_callback=emitter.emit_status,
            delta_callback=emitter.emit_delta,
            reset_callback=emitter.emit_clear_delta,
            source_snapshot=req.source_snapshot,
        )
        is_source_rename = isinstance(rag_response, (SourceRenameReply, SourceRenameCommand))
        resp_text, source_rename_event = persist_rag_response(chat_id, rag_response, generation=generation)
        await emit_source_rename_event(emitter, source_rename_event)

        # Asynchronous background memory extraction & contradiction reconciliation on edited turn (Issue #11)
        if not is_source_rename:
            try:
                async def run_bg_edit_memory():
                    from database import SessionLocal
                    edit_db = SessionLocal()
                    try:
                        from services.memory_service import extract_and_reconcile_research_memory
                        await extract_and_reconcile_research_memory(chat_id, req.message, edit_db, resp_text)
                    except Exception as m_err:
                        logger.debug(f"[Memory Extraction Edit Background Task Error]: {m_err}")
                    finally:
                        edit_db.close()

                asyncio.create_task(run_bg_edit_memory())
            except Exception:
                pass

        await emitter.emit_done(
            final_text=resp_text,
            message_payload={
                "role": "assistant",
                "content": resp_text,
                "created_at": get_utc_now().isoformat(),
                "variants": [resp_text],
                "active_variant_index": 0,
                "generations": [generation.model_dump(mode="json")],
            }
        )

    return create_sse_stream_response(stream_worker)


@router.post("/chats/{chat_id}/regenerate_stream")
async def regenerate_message_stream(chat_id: str, req: models.RegenerateMessageRequest, db: Session = Depends(get_db)):
    chat = db.query(ChatSession).filter(ChatSession.id == chat_id).first()
    if not chat:
        raise HTTPException(status_code=404, detail="Chat not found")
    generation = snapshot_answer_generation(chat)
        
    all_msgs = (
        db.query(ChatMessage)
        .filter(ChatMessage.chat_id == chat_id)
        .order_by(ChatMessage.created_at.asc(), ChatMessage.id.asc())
        .all()
    )
    if req.message_index < 0 or req.message_index >= len(all_msgs):
        raise HTTPException(status_code=400, detail="Invalid message index")
        
    target_msg = all_msgs[req.message_index]
    if target_msg.role != "assistant":
        raise HTTPException(status_code=400, detail="Only assistant messages can be regenerated")
        
    # Find the preceding user message
    user_prompt = ""
    for m in reversed(all_msgs[:req.message_index]):
        if m.role == "user":
            user_prompt = m.content or ""
            break
            
    # History up to the user message
    truncated_history = extract_chat_history_from_db_messages(all_msgs[:req.message_index])
    target_msg_id = target_msg.id
    
    async def stream_worker(emitter: SSEStreamEmitter):
        rag_response = await rag.query_chat(
            chat_id, 
            user_prompt, 
            chat_history=truncated_history, 
            status_callback=emitter.emit_status,
            delta_callback=emitter.emit_delta,
            reset_callback=emitter.emit_clear_delta,
            allow_source_rename=False,
        )
        if isinstance(rag_response, SourceRenameCommand):
            raise RuntimeError("Source changes cannot be replayed while regenerating a response.")
        resp_text, _ = persist_rag_response(chat_id, rag_response, persist_text_response=False)
        from database import SessionLocal
        bg_db = SessionLocal()
        try:
            db_msg = bg_db.query(ChatMessage).filter(ChatMessage.id == target_msg_id).first()
            if db_msg:
                # 1. Delete all descendant messages below this message (Truncate future history)
                bg_db.query(ChatMessage).filter(
                    ChatMessage.chat_id == chat_id,
                    ChatMessage.created_at > db_msg.created_at
                ).delete(synchronize_session=False)

                existing_variants = []
                if db_msg.variants_json:
                    try:
                        existing_variants = json.loads(db_msg.variants_json)
                    except Exception:
                        pass
                if not existing_variants and db_msg.content:
                    existing_variants = [db_msg.content]
                    
                existing_variants.append(resp_text)
                new_active_idx = len(existing_variants) - 1
                
                db_msg.content = resp_text
                db_msg.variants_json = json.dumps(existing_variants)
                db_msg.active_variant_index = new_active_idx
                db_msg.generations.append(AnswerGeneration(
                    id=generation.id, variant_index=new_active_idx,
                    selected_model=generation.selected_model,
                ))
                
                bg_chat = bg_db.query(ChatSession).filter(ChatSession.id == chat_id).first()
                if bg_chat:
                    bg_chat.updated_at = get_utc_now()
                commit_with_retry(bg_db)

                try:
                    from services.highlight_service import auto_ground_response_citations
                    asyncio.create_task(auto_ground_response_citations(chat_id, resp_text))
                except Exception:
                    pass

                # Asynchronous background memory extraction & contradiction reconciliation on regenerated turn (Issue #11)
                try:
                    async def run_bg_regenerate_memory():
                        from database import SessionLocal
                        regen_db = SessionLocal()
                        try:
                            from services.memory_service import extract_and_reconcile_research_memory
                            await extract_and_reconcile_research_memory(chat_id, user_prompt, regen_db, resp_text)
                        except Exception as m_err:
                            logger.debug(f"[Memory Extraction Regenerate Background Task Error]: {m_err}")
                        finally:
                            regen_db.close()

                    asyncio.create_task(run_bg_regenerate_memory())
                except Exception:
                    pass
                
                await emitter.emit_done(
                    final_text=resp_text,
                    message_index=req.message_index,
                    variants=existing_variants,
                    active_variant_index=new_active_idx,
                    message_payload={
                        "role": "assistant",
                        "content": resp_text,
                        "created_at": db_msg.created_at.isoformat() if getattr(db_msg, 'created_at', None) is not None else get_utc_now().isoformat(),
                        "variants": existing_variants,
                        "active_variant_index": new_active_idx,
                        "generations": [format_answer_generation(item).model_dump(mode="json") for item in db_msg.generations],
                    }
                )
        finally:
            bg_db.close()

    return create_sse_stream_response(stream_worker)


@router.put("/chats/{chat_id}/select_variant")
def select_message_variant(chat_id: str, req: models.SelectVariantRequest, db: Session = Depends(get_db)):
    all_msgs = db.query(ChatMessage).filter(ChatMessage.chat_id == chat_id).order_by(ChatMessage.created_at.asc()).all()
    if req.message_index < 0 or req.message_index >= len(all_msgs):
        raise HTTPException(status_code=400, detail="Invalid message index")
        
    target_msg = all_msgs[req.message_index]
    if target_msg.role != "assistant":
        raise HTTPException(status_code=400, detail="Only assistant messages have variants")
        
    variants = []
    if target_msg.variants_json:
        try:
            variants = json.loads(target_msg.variants_json)
        except Exception:
            variants = []
    if not variants and target_msg.content:
        variants = [target_msg.content]
        
    if req.variant_index < 0 or req.variant_index >= len(variants):
        raise HTTPException(status_code=400, detail="Invalid variant index")
        
    target_msg.active_variant_index = req.variant_index
    target_msg.content = variants[req.variant_index]
    commit_with_retry(db)
    return {
        "status": "success", 
        "active_variant_index": req.variant_index, 
        "content": target_msg.content
    }
