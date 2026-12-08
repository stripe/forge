export interface SessionBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface SessionRecord {
  type?: string;
  subtype?: string;
  source?: string;
  content?: unknown;
  timestamp?: string;
  sessionId?: string;
  session_id?: string;
  isCompactSummary?: boolean;
  isMeta?: boolean;
  isSidechain?: boolean;
  attachment?: unknown;
  rendered?: unknown;
  atis?: unknown;
  message?: { content?: string | SessionBlock[] };
}
