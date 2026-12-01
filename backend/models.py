from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StrictInt, StrictStr
from typing import List, Optional
from datetime import datetime

class ChatSessionCreate(BaseModel):
    title: str = "New Chat"
    model: Optional[str] = None
    profile_id: Optional[str] = None

class ChatSessionUpdate(BaseModel):
    title: Optional[str] = None
    model: Optional[str] = None
    profile_id: Optional[str] = None

class ChatSessionResponse(BaseModel):
    model_config = {"from_attributes": True}
    id: str
    title: str
    is_pinned: Optional[bool] = False
    model: Optional[str] = None
    profile_id: Optional[str] = None
    created_at: datetime
    updated_at: Optional[datetime] = None

class PinChatRequest(BaseModel):
    is_pinned: bool

class DocumentResponse(BaseModel):
    model_config = {"from_attributes": True}
    id: int
    filename: str
    title: Optional[str] = None
    created_at: datetime
    index: Optional[int] = None
    has_full_pdf: Optional[bool] = True
    is_oa: Optional[bool] = True

class AttachmentModel(BaseModel):
    type: str
    filename: str
    url: str

class AnswerGenerationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    variant_index: int = 0
    selected_model: str | None = None
    duration_ms: int | None = None
    completed_at: datetime | None = None


class AnswerCompletionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    duration_ms: StrictInt = Field(ge=0, le=604800000)
    completed_at: AwareDatetime


class ChatMessageResponse(BaseModel):
    model_config = {"from_attributes": True}
    role: str
    content: str
    created_at: datetime
    attachments: Optional[List[AttachmentModel]] = None
    variants: Optional[List[str]] = None
    active_variant_index: Optional[int] = 0
    generations: List[AnswerGenerationResponse] = Field(default_factory=list)


class ChatSourceSnapshotItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    doc_id: StrictInt
    title: StrictStr | None = None
    filename: StrictStr


class ChatQuery(BaseModel):
    message: str
    attachments: Optional[List[AttachmentModel]] = None
    source_snapshot: Optional[List[ChatSourceSnapshotItem]] = None

class ChatSessionDetailResponse(ChatSessionResponse):
    model_config = {"from_attributes": True}
    documents: List[DocumentResponse] = []
    messages: List[ChatMessageResponse] = []

class PaperCandidate(BaseModel):
    title: str
    year: Optional[str] = "N/A"
    doi: Optional[str] = ""
    url: Optional[str] = ""
    snippet: Optional[str] = ""
    authors: Optional[List[str]] = []
    venue: Optional[str] = ""
    pdf_url: Optional[str] = ""
    is_oa: Optional[bool] = True
    journal_metric: Optional[str] = ""
    indexing_type: Optional[str] = None
    scopus_status: Optional[str] = None
    scopus_source_snapshot: Optional[str] = None
    scopus_last_coverage_year: Optional[str] = None
    historical_sjr_quartile: Optional[str] = None
    historical_sjr: Optional[float] = None
    historical_sjr_year: Optional[str] = None
    sinta_status: Optional[str] = None
    citations: Optional[int] = 0

class ImportDoiRequest(BaseModel):
    doi: str

class ImportSourcesRequest(BaseModel):
    sources: List[PaperCandidate]

class EditMessageRequest(BaseModel):
    message_index: int
    message: str
    source_snapshot: Optional[List[ChatSourceSnapshotItem]] = None

class RegenerateMessageRequest(BaseModel):
    message_index: int # index of the assistant message to regenerate

class SelectVariantRequest(BaseModel):
    message_index: int
    variant_index: int

class BulkDeleteRequest(BaseModel):
    doc_ids: List[int]

class BulkDownloadRequest(BaseModel):
    doc_ids: List[int]

class BulkDeleteChatsRequest(BaseModel):
    chat_ids: List[str]

class RenameDocumentRequest(BaseModel):
    title: str

class HighlightRequest(BaseModel):
    claim: str
    doc_id: Optional[int] = None
    doc_num: Optional[int] = None

class CreateFactRequest(BaseModel):
    fact_text: str
    category: Optional[str] = "constraint"

class UpdateFactRequest(BaseModel):
    is_active: Optional[bool] = None
    fact_text: Optional[str] = None
    category: Optional[str] = None
