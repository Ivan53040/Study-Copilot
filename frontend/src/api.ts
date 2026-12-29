import type {
  AnalyzeReport,
  AppSettings,
  BacklinkSearchResponse,
  ChatRequestBody,
  ChatResponse,
  ChatStreamEvent,
  ModelOptions,
  ConversationDetail,
  ConversationSummary,
  ConceptProgress,
  CourseSummary,
  DailyPlan,
  Deadline,
  DocumentRow,
  Health,
  Job,
  LectureDocument,
  LecturePreview,
  LectureViewer,
  FormatPreview,
  NoteMentions,
  NotePreview,
  NoteTranslation,
  NoteVersion,
  OrganizerMove,
  OrganizerPreview,
  PastPaperQuestion,
  QuizResult,
  SearchResponse,
  SettingsPayload,
  StudySet,
  StudySetItem,
  SubmitResult,
  TodaySummary,
  TranslatedNoteResult,
  TransformationTemplate,
  TreeNode,
  VaultScope,
  VaultGraph,
  VaultNote,
  VoiceNoteResult,
  VoiceNoteStatus,
  VoiceTranscriptionResult,
  WikiGraph,
  WikiPagesResponse,
} from "./types";

// Calls go through the Vite proxy (/api -> backend). Override with VITE_API_BASE.
// `npm run build:web` (mode "web", used by the one-click launcher) is served by
// the backend itself, so API calls go to the same origin with no prefix.
let BASE =
  import.meta.env.MODE === "web" ? "" : (import.meta.env.VITE_API_BASE ?? "/api");

/** Point API calls at another backend (the desktop app picks its port at launch). */
export function setApiBase(url: string) {
  BASE = url.replace(/\/+$/, "");
}

export function apiBase() {
  return BASE;
}

/**
 * In the packaged desktop app, ask it which port its backend is on (the port
 * is chosen at launch so it never collides with other local servers).
 */
export async function initApiBase(): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const url = await invoke<string | null>("backend_url");
    if (url) setApiBase(url);
  } catch {
    /* dev build or older shell: keep the build-time default */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The packaged app spawns the backend at launch, so the first calls may hit a
// not-yet-listening server. Retry connection failures (not HTTP errors) for
// ~30s so a slow backend start doesn't strand the UI with an error.
const CONNECT_ATTEMPTS = 44; // 44 × 700ms ≈ 30s

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        headers: { "Content-Type": "application/json" },
        ...init,
      });
    } catch (e) {
      lastErr = e; // network error (backend not up yet) -> retry
      await sleep(700);
      continue;
    }
    if (!res.ok) {
      let detail = res.statusText;
      try {
        const body = await res.json();
        detail = body.detail ?? JSON.stringify(body);
      } catch {
        /* ignore */
      }
      throw new Error(`${res.status}: ${detail}`);
    }
    return res.json() as Promise<T>;
  }
  throw new Error(`Cannot reach backend: ${(lastErr as Error)?.message ?? "network error"}`);
}

async function requestForm<T>(path: string, form: FormData): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        method: "POST",
        body: form,
      });
    } catch (e) {
      lastErr = e;
      await sleep(700);
      continue;
    }
    if (!res.ok) {
      let detail = res.statusText;
      try {
        const body = await res.json();
        detail = body.detail ?? JSON.stringify(body);
      } catch {
        /* ignore */
      }
      throw new Error(`${res.status}: ${detail}`);
    }
    return res.json() as Promise<T>;
  }
  throw new Error(`Cannot reach backend: ${(lastErr as Error)?.message ?? "network error"}`);
}

async function errorDetail(res: Response): Promise<string> {
  let detail = res.statusText;
  try {
    const body = await res.json();
    detail = body.detail ?? JSON.stringify(body);
  } catch {
    /* ignore */
  }
  return `${res.status}: ${detail}`;
}

/**
 * Ask a question and receive the answer as it is written (NDJSON events from
 * `POST /chat/stream`). Resolves with the saved answer; abort `signal` to stop
 * early (the backend keeps what was written so far).
 */
async function chatStream(
  body: ChatRequestBody,
  { signal, onEvent }: { signal?: AbortSignal; onEvent: (event: ChatStreamEvent) => void },
): Promise<ChatResponse> {
  let res: Response | null = null;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6 && !res; attempt++) {
    try {
      res = await fetch(`${BASE}/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
      await sleep(700);
    }
  }
  if (!res) {
    throw new Error(`Cannot reach backend: ${(lastErr as Error)?.message ?? "network error"}`);
  }
  if ((res.status === 404 || res.status === 405) && !res.headers.get("content-type")?.includes("ndjson")) {
    // A backend without streaming: answer in one piece.
    const result = await request<ChatResponse>("/chat", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
    onEvent({ type: "done", ...result });
    return result;
  }
  if (!res.ok || !res.body) throw new Error(await errorDetail(res));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let final: ChatResponse | null = null;
  const handle = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as ChatStreamEvent;
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "done") final = event;
    onEvent(event);
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        handle(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    handle(buffer + decoder.decode());
  } finally {
    reader.releaseLock();
  }
  if (!final) throw new Error("The answer stopped unexpectedly. Try again.");
  return final;
}

export const api = {
  health: () => request<Health>("/health"),

  settings: () => request<AppSettings>("/settings"),

  /** Models for the chat box, with Claude Code / Codex install + sign-in status. */
  modelOptions: (refresh = false) =>
    request<ModelOptions>(`/settings/models${refresh ? "?refresh=true" : ""}`),

  /** One-word reply from a model: checks a subscription end to end. */
  testModel: (provider: string, model?: string) =>
    request<{ ok: boolean; reply: string; model: string; seconds: number }>("/settings/test-model", {
      method: "POST",
      body: JSON.stringify({ provider, model }),
    }),

  saveSettings: (body: SettingsPayload) =>
    request<{ saved: boolean; settings: AppSettings }>("/settings", {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  testLlm: (base_url: string, model: string) =>
    request<{
      connected: boolean;
      model_available: boolean | null;
      models: string[];
    }>("/settings/test-llm", {
      method: "POST",
      body: JSON.stringify({ base_url, model }),
    }),

  courses: () => request<{ courses: CourseSummary[] }>("/courses"),
  scopes: () => request<{ scopes: VaultScope[] }>("/scopes"),

  studySets: () => request<{ study_sets: StudySet[] }>("/study-sets"),

  saveStudySet: (body: {
    name: string;
    course?: string | null;
    scope_path?: string | null;
    items: StudySetItem[];
  }, id?: number) =>
    request<StudySet>(id ? `/study-sets/${id}` : "/study-sets", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(body),
    }),

  deleteStudySet: (id: number) =>
    request<{ deleted: number }>(`/study-sets/${id}`, { method: "DELETE" }),

  jobs: () => request<{ jobs: Job[] }>("/jobs"),

  job: (id: number) => request<Job>(`/jobs/${id}`),

  createJob: (type: string, payload: Record<string, unknown> = {}) =>
    request<Job>("/jobs", {
      method: "POST",
      body: JSON.stringify({ type, payload }),
    }),

  scanVault: () =>
    request<{
      new: number;
      updated: number;
      unchanged: number;
      deleted: number;
      chunks: number;
      errors: string[];
    }>("/ingest/scan", {
      method: "POST",
      body: JSON.stringify({ course: null }),
    }),

  lectureMaterials: () =>
    request<{ count: number; documents: LectureDocument[] }>("/lecture-materials"),

  lectureMaterial: (id: number) =>
    request<LecturePreview>(`/lecture-materials/${id}`),

  lectureViewer: (id: number) =>
    request<LectureViewer>(`/lecture-materials/${id}/viewer`),

  lectureViewerPageUrl: (id: number, page: number, scale: number) =>
    `${BASE}/lecture-materials/${id}/viewer/pages/${page}?scale=${scale}`,
  sourcePageUrl: (id: number, page: number) =>
    `${BASE}/source-pages/${id}/${page}`,

  importLectureFolder: (folder_path: string) =>
    request<{ count: number; paths: string[] }>("/lecture-materials/import-folder", {
      method: "POST",
      body: JSON.stringify({ folder_path }),
    }),

  documents: (course: string) =>
    request<{ course: string; count: number; documents: DocumentRow[] }>(
      `/courses/${encodeURIComponent(course)}/documents`,
    ),

  scopeDocuments: (path: string) =>
    request<{ path: string; count: number; documents: DocumentRow[] }>(
      `/scope-documents?path=${encodeURIComponent(path)}`,
    ),

  search: (body: {
    query: string;
    course?: string | null;
    scope_path?: string | null;
    study_set_id?: number | null;
    source_type?: string | null;
    max_trust_level?: number | null;
    week?: number | null;
    limit?: number;
    include_content?: boolean;
  }) =>
    request<SearchResponse>("/search", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  chat: (body: ChatRequestBody) =>
    request<ChatResponse>("/chat", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  chatStream,

  conversations: (limit = 50) =>
    request<{ conversations: ConversationSummary[] }>(`/conversations?limit=${limit}`),

  conversation: (id: number) => request<ConversationDetail>(`/conversations/${id}`),

  renameConversation: (id: number, title: string) =>
    request<{ id: number; title: string | null }>(`/conversations/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),

  deleteConversation: (id: number) =>
    request<{ deleted: number }>(`/conversations/${id}`, { method: "DELETE" }),

  generateNote: (body: {
    course?: string | null;
    scope_path?: string | null;
    scope_name?: string | null;
    study_set_id?: number | null;
    week?: number | null;
    topic?: string | null;
    write?: boolean;
  }) =>
    request<NotePreview>("/notes/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  voiceNoteStatus: () => request<VoiceNoteStatus>("/voice-notes/status"),

  transcribeVoiceNote: (body: {
    audio: Blob;
    filename: string;
  }) => {
    const form = new FormData();
    form.append("audio", body.audio, body.filename);
    return requestForm<VoiceTranscriptionResult>("/voice-notes/transcribe", form);
  },

  generateVoiceNoteFromTranscript: (body: {
    transcript: string;
    title?: string | null;
    course?: string | null;
    folder?: string | null;
    write?: boolean;
  }) =>
    request<VoiceNoteResult>("/voice-notes/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  createVoiceNote: (body: {
    audio: Blob;
    filename: string;
    title?: string | null;
    course?: string | null;
    folder?: string | null;
    write?: boolean;
  }) => {
    const form = new FormData();
    form.append("audio", body.audio, body.filename);
    if (body.title) form.append("title", body.title);
    if (body.course) form.append("course", body.course);
    if (body.folder) form.append("folder", body.folder);
    form.append("write", String(body.write ?? true));
    return requestForm<VoiceNoteResult>("/voice-notes", form);
  },

  translateNoteText: (body: { text: string; context?: string | null }) =>
    request<NoteTranslation>("/notes/translate", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  translateWholeNote: (path: string, background = true) =>
    request<TranslatedNoteResult>("/notes/translate-note", {
      method: "POST",
      body: JSON.stringify({ path, background }),
    }),

  generateQuiz: (body: {
    course?: string | null;
    scope_path?: string | null;
    scope_name?: string | null;
    study_set_id?: number | null;
    week?: number | null;
    topic?: string | null;
    num_questions?: number;
    document_ids?: number[] | null;
  }) =>
    request<QuizResult>("/quizzes/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  submitQuiz: (quizId: number, answers: { question_id: number; answer: string }[]) =>
    request<SubmitResult>(`/quizzes/${quizId}/submit`, {
      method: "POST",
      body: JSON.stringify({ answers }),
    }),

  today: (params: { course?: string | null; minutes?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.course) query.set("course", params.course);
    if (params.minutes) query.set("minutes", String(params.minutes));
    const suffix = query.toString();
    return request<TodaySummary>(`/today${suffix ? `?${suffix}` : ""}`);
  },

  deadlines: (includePast = false) =>
    request<{ deadlines: Deadline[] }>(`/deadlines${includePast ? "?include_past=true" : ""}`),

  createDeadline: (body: { title: string; date: string; course?: string | null; kind?: Deadline["kind"] }) =>
    request<Deadline>("/deadlines", { method: "POST", body: JSON.stringify(body) }),

  deleteDeadline: (id: number) =>
    request<{ deleted: number }>(`/deadlines/${id}`, { method: "DELETE" }),

  progress: (course: string) =>
    request<{ course: string; concepts: ConceptProgress[] }>(
      `/progress/${encodeURIComponent(course)}`,
    ),

  dailyPlan: (body: {
    course?: string | null;
    study_set_id?: number | null;
    available_minutes?: number;
    exam_date?: string | null;
    write?: boolean;
  }) =>
    request<DailyPlan>("/plans/daily", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  analyzePastPapers: (course: string | null) =>
    request<AnalyzeReport>("/past-papers/analyze", {
      method: "POST",
      body: JSON.stringify({ course }),
    }),

  pastPapers: (course: string) =>
    request<{ course: string; count: number; questions: PastPaperQuestion[] }>(
      `/past-papers/${encodeURIComponent(course)}`,
    ),

  generateExam: (body: {
    course?: string | null;
    scope_path?: string | null;
    scope_name?: string | null;
    study_set_id?: number | null;
    week?: number | null;
    topic?: string | null;
    num_questions?: number;
  }) =>
    request<QuizResult>("/exams/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  vaultTree: () => request<TreeNode>("/vault/tree"),

  organizerPreview: () =>
    request<OrganizerPreview>("/vault/organize/preview", { method: "POST" }),

  organizerApply: (moves: OrganizerMove[]) =>
    request<{ applied: number; moves: OrganizerMove[]; manifest?: string }>(
      "/vault/organize/apply",
      {
        method: "POST",
        body: JSON.stringify({
          moves: moves.map((move) => ({
            from_path: move.from,
            to_path: move.to,
            reason: move.reason,
          })),
        }),
      },
    ),

  vaultNote: (path: string, options: { links?: boolean } = {}) =>
    request<VaultNote>(
      `/vault/note?path=${encodeURIComponent(path)}${options.links === false ? "&links=false" : ""}`,
    ),

  /** Resolved outgoing links + backlinks, fetched separately so text shows first. */
  vaultNoteLinks: (path: string) =>
    request<Pick<VaultNote, "path" | "links" | "backlinks">>(
      `/vault/note-links?path=${encodeURIComponent(path)}`,
    ),

  vaultSaveNote: (path: string, content: string) =>
    request<{ path: string; written: boolean; backup: string | null }>(
      "/vault/note",
      { method: "PUT", body: JSON.stringify({ path, content }) },
    ),

  /** A new note; fails (409) when there is already a file at `path`. */
  vaultCreateNote: (path: string, content: string) =>
    request<{ path: string; written: boolean }>("/vault/note", {
      method: "PUT",
      body: JSON.stringify({ path, content, create: true }),
    }),

  vaultCreateFolder: (path: string) =>
    request<{ path: string; created: boolean }>("/vault/folder", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  formatPreview: (path: string, content?: string) =>
    request<FormatPreview>("/vault/format/preview", {
      method: "POST",
      body: JSON.stringify({ path, content }),
    }),

  vaultGraph: () => request<VaultGraph>("/vault/graph"),

  vaultBacklinks: (path: string, aliases: string[] = []) => {
    const params = new URLSearchParams({ path });
    aliases.filter(Boolean).forEach((alias) => params.append("alias", alias));
    return request<NoteMentions>(`/vault/backlinks?${params.toString()}`);
  },

  vaultBacklinkSearch: (q: string) =>
    request<BacklinkSearchResponse>(
      `/vault/backlinks/search?q=${encodeURIComponent(q)}`,
    ),

  vaultBacklinkReview: (path: string, aliases: string[] = []) =>
    request<NoteMentions>("/vault/backlinks/review", {
      method: "POST",
      body: JSON.stringify({ path, aliases }),
    }),

  vaultLinkMention: (body: {
    source_path: string;
    target_path: string;
    line: number;
    start: number;
    end: number;
    aliases?: string[];
  }) =>
    request<{ path: string; written: boolean; link: string }>(
      "/vault/backlinks/link",
      { method: "POST", body: JSON.stringify(body) },
    ),

  wikiBacklinkReview: (course?: string | null) =>
    request<Job>("/wiki/backlinks/review", {
      method: "POST",
      body: JSON.stringify({ course: course ?? null }),
    }),

  wikiBuild: (body: {
    course?: string | null;
    scope_path?: string | null;
    name?: string | null;
    force?: boolean;
  }) => request<Job>("/wiki/build", { method: "POST", body: JSON.stringify(body) }),

  wikiPages: (course?: string | null) =>
    request<WikiPagesResponse>(
      `/wiki/pages${course ? `?course=${encodeURIComponent(course)}` : ""}`,
    ),

  wikiGraph: (course?: string | null) =>
    request<WikiGraph>(
      `/wiki/graph${course ? `?course=${encodeURIComponent(course)}` : ""}`,
    ),

  vaultSearch: (q: string) =>
    request<{ results: { path: string; title: string }[] }>(
      `/vault/search?q=${encodeURIComponent(q)}`,
    ),

  vaultRename: (from_path: string, to_path: string) =>
    request<{ from: string; to: string; links_updated: number }>("/vault/rename", {
      method: "POST",
      body: JSON.stringify({ from_path, to_path }),
    }),

  vaultCopy: (from_path: string, to_path: string) =>
    request<{ from: string; to: string }>("/vault/copy", {
      method: "POST",
      body: JSON.stringify({ from_path, to_path }),
    }),

  vaultMove: (from_path: string, to_folder: string) =>
    request<{ from: string; to: string; type: "file" | "folder"; links_updated: number }>("/vault/move", {
      method: "POST",
      body: JSON.stringify({ from_path, to_folder }),
    }),

  vaultImport: (source_paths: string[], target_folder: string) =>
    request<{
      count: number;
      imported: { source: string; path: string; type: "file" | "folder" }[];
    }>("/vault/import", {
      method: "POST",
      body: JSON.stringify({ source_paths, target_folder }),
    }),

  vaultMerge: (target_path: string, source_path: string, delete_source = false) =>
    request<{ target: string; source: string; deleted: unknown }>("/vault/merge", {
      method: "POST",
      body: JSON.stringify({ target_path, source_path, delete_source }),
    }),

  vaultSetProperty: (path: string, key: string, value: string) =>
    request<{ path: string; key: string; value: string }>("/vault/property", {
      method: "POST",
      body: JSON.stringify({ path, key, value }),
    }),

  vaultVersions: (path: string) =>
    request<{ path: string; versions: NoteVersion[] }>(
      `/vault/versions?path=${encodeURIComponent(path)}`,
    ),

  vaultRestoreVersion: (path: string, version_id: string) =>
    request<{ path: string; written: boolean }>("/vault/versions/restore", {
      method: "POST",
      body: JSON.stringify({ path, version_id }),
    }),

  vaultDelete: (path: string) =>
    request<{ deleted: string; backup: string }>("/vault/delete", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  vaultReveal: (path: string) =>
    request<{ revealed: string }>("/vault/reveal", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  vaultOpenExternal: (path: string) =>
    request<{ opened: string }>("/vault/open-external", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  vaultExportPdf: (path: string) =>
    request<{ pdf: string }>("/vault/export-pdf", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  transformationTemplates: () =>
    request<{ templates: TransformationTemplate[] }>("/transformations/templates"),

  runTransformation: (body: {
    template_id: number;
    target_kind: "document" | "vault_note" | "study_set";
    target_ref?: string | null;
    study_set_id?: number | null;
  }) =>
    request<{ run: Record<string, unknown>; job: Job }>("/transformations/run", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  deepAsk: (body: {
    question: string;
    course?: string | null;
    scope_path?: string | null;
    study_set_id?: number | null;
    max_searches?: number;
  }) =>
    request<Job>("/ask/deep", {
      method: "POST",
      body: JSON.stringify(body),
    }),
};
