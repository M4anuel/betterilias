import { feedbackFilesCache, feedbackFilesKey } from './feedbackFilesCache';
import { t, getLanguage } from './i18n';
import { unisportCompanionRequest } from './unisport';
import { clearPrivate as clearUnisportPrivate } from './unisportCache';
import {
  AuthStatus,
  AuthoringContext, AuthoringResult, FileLicense,
  ManagementResponse, DeleteReview,
  CourseLogsResponse,
  CourseMaterialsResponse,
  DashboardResponse,
  ExerciseInfoResponse,
  ExerciseOverviewResponse,
  ExerciseSubmissionsResponse,
  GradeSubmissionRequest,
  GradeSubmissionResponse,
  PodcastSeriesResponse,
  SemesterScreenResponse,
  StudentAssignmentDetail,
  FeedbackFilesResponse,
  MaterialItem,
  RepositoryResponse,
  MembershipAction, MembershipFormResponse, MembershipResult,
  TeamCandidatesResponse,
  TAAssignmentListItem,
  TAAssignmentListResponse,
  AssignmentOrderUpdateRequest,
  TAInstructionFileItem,
  TAAssignmentDetailResponse,
  SaveTAAssignmentRequest,
  ApplyAllocationRequest,
  ApplyAllocationResponse,
  FeedbackImportPreviewResponse,
  FeedbackImportCommitRequest,
  FeedbackImportCommitResponse,
  SemesterCalendarResponse,
  CourseScheduleRuleInput,
  CourseCalendarInfo,
  CalendarSubscriptionResponse,
} from '../types';
import { cache } from './cache';
import { reportConnection } from './connection';
import type { VideoStreamInfo } from '../types';
import { navigationGuard } from './navigationGuard';
import { considerDiagnosticResponse, clientDiagnostic } from './diagnosticReports';


export const API_BASE = '/api';

let renewalInFlight: Promise<boolean> | null = null;
let lastRenewalFailureAt = 0;

async function trySilentUnibeIliasRenewal(): Promise<boolean> {
  if (localStorage.getItem('betterilias_logout_paused') === '1') return false;
  const credential = localStorage.getItem('betterilias_unisport_session');
  if (!credential || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return false;
  if (Date.now() - lastRenewalFailureAt < 30_000) return false;
  if (renewalInFlight) return renewalInFlight;

  renewalInFlight = (async () => {
    try {
      const connRes = await fetch(`${API_BASE}/auth/unibe/connection`, {
        credentials: 'omit',
        headers: { 'X-Unisport-Session': credential },
        cache: 'no-store',
      });
      if (!connRes.ok) {
        lastRenewalFailureAt = Date.now();
        return false;
      }
      const conn = await connRes.json();
      if (conn?.phase !== 'connected' || !conn.affiliation || !conn.scope) {
        lastRenewalFailureAt = Date.now();
        return false;
      }
      const currentSid = cache.getSessionId();
      const headers: Record<string, string> = {
        'X-Unisport-Session': credential,
        'X-Unisport-Scope': conn.scope,
        'X-Unisport-Affiliation': conn.affiliation,
      };
      if (currentSid && currentSid !== 'default') headers['X-Session-Id'] = currentSid;
      const iliasRes = await fetch(`${API_BASE}/auth/unibe/ilias-connection`, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        cache: 'no-store',
      });
      if (!iliasRes.ok) {
        lastRenewalFailureAt = Date.now();
        return false;
      }
      const ilias = await iliasRes.json();
      if (ilias?.authenticated && ilias.session_id) {
        cache.setSessionId(ilias.session_id);
        return true;
      }
      lastRenewalFailureAt = Date.now();
      return false;
    } catch {
      lastRenewalFailureAt = Date.now();
      return false;
    } finally {
      renewalInFlight = null;
    }
  })();

  return renewalInFlight;
}

/** User-requested ILIAS renewal through the active UniBE login. */
export async function renewIliasSession(): Promise<boolean> {
  if (!renewalInFlight) lastRenewalFailureAt = 0;
  const renewed = await trySilentUnibeIliasRenewal();
  if (renewed) window.dispatchEvent(new Event('betterilias-ilias-renewed'));
  return renewed;
}
document.addEventListener('BETTERILIAS_LOGGED_OUT', () => {
  cache.invalidateSessionRequests();cache.clearSessionContent();
  clearUnisportPrivate();
  localStorage.setItem('betterilias_logout_paused','1');
  window.dispatchEvent(new Event('unisport-connection-changed'));
  window.dispatchEvent(new Event('betterilias-logged-out'));
  reportAuthEvidence(false, ++requestSequence);
});
class ResponseFailure extends Error {}
let requestSequence = 0;
let lastAuthEvidence = 0;
function reportAuthEvidence(authenticated: boolean, sequence: number) {
  if (sequence < lastAuthEvidence) return;
  lastAuthEvidence = sequence;
  window.dispatchEvent(new CustomEvent('ilias-session', { detail: authenticated }));
}

export function apiError(error: { detail?: unknown }): string | undefined {
  if (typeof error.detail === 'string') return error.detail;
  if (Array.isArray(error.detail)) return error.detail.map(item => item.msg).filter(Boolean).join(' ');
  return undefined;
}

// Protected API responses confirm the current session, including expiry.
export async function sessionFetch(input: string, init?: RequestInit & { trackPending?: boolean }): Promise<Response> {
  if(localStorage.getItem('betterilias_logout_paused')==='1' && !input.startsWith(`${API_BASE}/auth/`) && !input.startsWith(`${API_BASE}/diagnostics/`))
    throw new DOMException(t('auth.session_required'),'AbortError');
  const sessionId = cache.getSessionId();
  const scope = cache.getRequestScope();
  const sequence = ++requestSequence;
  const assertCurrent = () => {
    if (scope.key !== cache.getRequestScope().key || scope.signal.aborted) {
      throw new DOMException(t('connection.changed'), 'AbortError');
    }
  };
  const headers = new Headers(init?.headers);
  headers.delete('X-BetterIlias-Browser-Id');
  headers.set('Accept-Language', getLanguage());
  if (sessionId && !headers.has('X-Session-Id')) {
    headers.set('X-Session-Id', sessionId);
  }

  const isMutation = Boolean(
    init?.method && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(init.method.toUpperCase())
  );
  if (isMutation && init?.trackPending !== false) {
    navigationGuard.incrementPending();
  }

  const retryRead = async () => {
    assertCurrent();
    if (!isMutation) return sessionFetch(input, { ...init, signal: undefined });
    // A failed write may have succeeded remotely. Check reachability without replaying it.
    const status = await sessionFetch(`${API_BASE}/auth/status`);
    if (status.ok) reportConnection(null, input);
  };
  // Bound the wait for response headers, then release the timer so large streamed
  // downloads can finish. Keep caller cancellation active for the response body.
  const timeout = new AbortController();
  const deadline = !isMutation ? window.setTimeout(() => timeout.abort(new DOMException('Read timed out', 'TimeoutError')), 25000) : undefined;

  try {
    const response = await fetch(input, {
      ...init,
      credentials: 'same-origin',
      signal: AbortSignal.any([scope.signal, ...(init?.signal ? [init.signal] : []), ...(!isMutation ? [timeout.signal] : [])]),
      headers,
    });

    assertCurrent();
    // A credential can change after headers arrive, while the JSON body is pending.
    const guarded = <T,>(read: () => Promise<T>) => async () => { const data = await read(); assertCurrent(); return data; };
    response.json = guarded(response.json.bind(response));
    response.text = guarded(response.text.bind(response));
    response.blob = guarded(response.blob.bind(response));
    response.arrayBuffer = guarded(response.arrayBuffer.bind(response));
    response.formData = guarded(response.formData.bind(response));

    if (!input.startsWith(`${API_BASE}/diagnostics/`)) {
      considerDiagnosticResponse(response.headers, sessionId);
      reportConnection([502, 503, 504].includes(response.status) ? 'unavailable' : null, input, retryRead);
    }
    if (response.status === 401) {
      reportAuthEvidence(false, sequence);
    } else if (response.ok && !input.startsWith(`${API_BASE}/auth/`) && !input.startsWith(`${API_BASE}/diagnostics/`)) {
      reportAuthEvidence(true, sequence);
    }
    if (!isMutation && response.status === 401) throw new ResponseFailure(t('connection.auth'));
    if (!isMutation && [502, 503, 504].includes(response.status)) throw new ResponseFailure(t('connection.failed'));
    if (!isMutation && response.status === 403) throw new ResponseFailure(t('errors.forbidden'));
    if (!isMutation && response.status === 404) throw new ResponseFailure(t('errors.not_found'));
    if (!isMutation && response.status === 429) throw new ResponseFailure(t('errors.rate_limited'));
    if (!isMutation && response.status >= 500) throw new ResponseFailure(t('errors.load_failed'));
    return response;
  } catch (error) {
    assertCurrent();
    if (error instanceof ResponseFailure) throw error;
    if (!(error instanceof DOMException && error.name === 'AbortError') && !input.startsWith(`${API_BASE}/diagnostics/`)) void clientDiagnostic('CLIENT_CONNECTION');
    if (!init?.signal?.aborted && (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError'))) {
      if (!input.startsWith(`${API_BASE}/diagnostics/`)) reportConnection(navigator.onLine ? 'unavailable' : 'offline', input, retryRead);
      if (!isMutation) throw new Error(t('connection.failed'));
    }
    throw error;
  } finally {
    window.clearTimeout(deadline);
    if (isMutation && init?.trackPending !== false) {
      navigationGuard.decrementPending();
    }
  }
}

const inFlightManagement = new Map<string, Promise<ManagementResponse>>();

function confirmedCreation(value: unknown, kind: 'fold' | 'file'): AuthoringResult {
  const result = value as Partial<AuthoringResult> | null;
  if (!result || result.success !== true || !Array.isArray(result.items) || result.items.length !== 1 ||
      !result.items.every(item => item && typeof item.ref_id === 'string' && /^\d+$/.test(item.ref_id) &&
        item.item_type === kind && typeof item.title === 'string')) {
    throw new Error(t('authoring.uncertain'));
  }
  return result as AuthoringResult;
}

export const api = {
  async getVideoCaptions(url: string, track: number, signal?: AbortSignal): Promise<string> {
    const res = await sessionFetch(`${API_BASE}/courses/video-captions?url=${encodeURIComponent(url)}&track=${track}`, { cache: 'no-store', signal });
    if (!res.ok) throw new Error(t('player.captions_failed'));
    return res.text();
  },
  async getVideoStream(url: string): Promise<VideoStreamInfo> {
    const res = await sessionFetch(`${API_BASE}/courses/video-stream-info?url=${encodeURIComponent(url)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(t('player.resolve_failed'));
    return res.json();
  },
  getManagement(refId: string): Promise<ManagementResponse> {
    const key = `${cache.getRequestScope().key}:${refId}`;
    const existing = inFlightManagement.get(key);
    if (existing) return existing;
    const req = (async () => {
      try {
        const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/management`, { cache: 'no-store' });
        if (!res.ok) throw new Error(apiError(await res.json().catch(() => ({}))) || t('management.load_failed'));
        return await res.json();
      } finally {
        inFlightManagement.delete(key);
      }
    })();
    inFlightManagement.set(key, req);
    return req;
  },
  async reviewDeletion(refId: string, item_ids: string[]): Promise<DeleteReview> {
    const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/deletion-review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item_ids }),
    });
    if (!res.ok) throw new Error(apiError(await res.json().catch(() => ({}))) || t('management.inspection_incomplete'));
    return res.json();
  },
  async deleteMaterials(refId: string, item_ids: string[], revision: string): Promise<{ success: boolean; deleted_ids: string[] }> {
    const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/batch/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item_ids, revision }),
    });
    if (!res.ok) throw new Error(apiError(await res.json().catch(() => ({}))) || t('management.delete_uncertain'));
    return res.json();
  },
  async saveMaterialOrder(refId: string, item_ids: string[], revision: string): Promise<void> {
    const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/order`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item_ids, revision }),
    });
    if (!res.ok) throw new Error(apiError(await res.json().catch(() => ({}))) || t('management.order_uncertain'));
  },
  async getAuthoringContext(refId: string): Promise<AuthoringContext> {
    const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/authoring-context`, { cache: 'no-store' });
    if (!res.ok) throw new Error(t('authoring.load_failed'));
    return res.json();
  },
  async getFileCreationOptions(refId: string): Promise<{ licenses: FileLicense[] }> {
    const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/files/options`, { cache: 'no-store' });
    if (!res.ok) throw new Error(apiError(await res.json().catch(() => ({}))) || t('authoring.load_failed'));
    return res.json();
  },
  async getFolderCreationOptions(refId: string): Promise<{ templates: FileLicense[] }> {
    const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/folders/options`, { cache: 'no-store' });
    if (!res.ok) throw new Error(apiError(await res.json().catch(() => ({}))) || t('authoring.load_failed'));
    return res.json();
  },
  async createFolder(refId: string, values: { title: string; description: string; template_id: string }): Promise<AuthoringResult> {
    const res = await sessionFetch(`${API_BASE}/materials/${encodeURIComponent(refId)}/folders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values),
    });
    if (!res.ok) throw new Error(apiError(await res.json().catch(() => ({}))) || t('authoring.uncertain'));
    return confirmedCreation(await res.json().catch(() => null), 'fold');
  },
  uploadCourseFile(refId: string, file: File, license: string, onProgress: (progress: number) => void): Promise<AuthoringResult> {
    const scope = cache.getRequestScope();
    const sequence = ++requestSequence;
    navigationGuard.incrementPending();
    return new Promise<AuthoringResult>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_BASE}/materials/${encodeURIComponent(refId)}/files`);
      xhr.setRequestHeader('Accept-Language', getLanguage());
      const sessionId = cache.getSessionId();
      if (sessionId) xhr.setRequestHeader('X-Session-Id', sessionId);
      xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress(Math.round(event.loaded / event.total * 100)); };
      // The body is transferred, but ILIAS still has to receive, save and verify it.
      xhr.upload.onload = () => onProgress(100);
      xhr.onerror = () => reject(new Error(t('authoring.uncertain')));
      xhr.onabort = () => reject(new Error(t('authoring.uncertain')));
      xhr.onload = () => {
        if (scope.key !== cache.getRequestScope().key || scope.signal.aborted) {
          reject(new DOMException(t('connection.changed'), 'AbortError')); return;
        }
        considerDiagnosticResponse({ get: name => xhr.getResponseHeader(name) }, sessionId);
        let data;
        try { data = JSON.parse(xhr.responseText); } catch { reject(new Error(t('authoring.uncertain'))); return; }
        if (xhr.status === 401) reportAuthEvidence(false, sequence);
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const result = confirmedCreation(data, 'file');
            reportAuthEvidence(true, sequence);
            resolve(result);
          } catch (error) { reject(error); }
        } else reject(new Error(apiError(data) || t('authoring.uncertain')));
      };
      const body = new FormData();
      body.append('file', file); body.append('license', license);
      xhr.send(body);
    }).finally(() => navigationGuard.decrementPending());
  },
  async prepareMobileSession(): Promise<{ handoff_token: string; expires_in: number }> {
    const headers: Record<string, string> = {};
    try {
      const unisportCred = localStorage.getItem('betterilias_unisport_session');
      if (unisportCred && /^[A-Za-z0-9_-]{43}$/.test(unisportCred)) {
        headers['X-Unisport-Session'] = unisportCred;
      }
    } catch { /* Storage is optional. */ }
    const res = await sessionFetch(`${API_BASE}/auth/mobile-session`, { method: 'POST', headers, cache: 'no-store' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Die mobile Verbindung konnte nicht vorbereitet werden"));
    }
    return res.json();
  },
  async getMembershipForm(refId: string, action: MembershipAction): Promise<MembershipFormResponse> {
    const res = await sessionFetch(`${API_BASE}/courses/${encodeURIComponent(refId)}/membership?action=${action}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Kursaktion konnte nicht geladen werden"));
    }
    return res.json();
  },

  async changeMembership(refId: string, action: MembershipAction, values: Record<string, string>): Promise<MembershipResult> {
    const res = await sessionFetch(`${API_BASE}/courses/${encodeURIComponent(refId)}/membership`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, values }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Kursaktion fehlgeschlagen"));
    }
    return res.json();
  },
  async getRepository(refId: string): Promise<RepositoryResponse> {
    const res = await sessionFetch(`${API_BASE}/repository/${encodeURIComponent(refId)}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Magazin konnte nicht geladen werden"));
    }
    return res.json();
  },
  async getAuthStatus(): Promise<AuthStatus> {
    if(localStorage.getItem('betterilias_logout_paused')==='1')return {authenticated:false,cookies_present:false};
    const res = await sessionFetch(`${API_BASE}/auth/status`);
    if (!res.ok) throw new Error(t("Failed to fetch auth status"));
    const data: AuthStatus = await res.json();
    if (data.authenticated && data.session_id) {
      cache.setSessionId(data.session_id);
      return data;
    }
    if (await trySilentUnibeIliasRenewal()) {
      const retry = await sessionFetch(`${API_BASE}/auth/status`);
      if (retry.ok) {
        const refreshed: AuthStatus = await retry.json();
        if (refreshed.authenticated && refreshed.session_id) cache.setSessionId(refreshed.session_id);
        return refreshed;
      }
    }
    return data;
  },

  async logout(options?: { revokeSwitch?: boolean }): Promise<{ switchRevoked?: boolean | null }> {
    localStorage.setItem('betterilias_logout_paused','1');
    cache.invalidateSessionRequests();
    const scope = cache.getRequestScope();
    let switchRevoked: boolean | null | undefined;
    try {
      const credential = localStorage.getItem('betterilias_unisport_session');
      const hasValidCredential = Boolean(credential && /^[A-Za-z0-9_-]{43}$/.test(credential));
      if (options?.revokeSwitch) {
        const headers: Record<string, string> = { 'X-ILIAS-Logout': '1', 'X-Switch-Revoke': '1' };
        if (hasValidCredential && credential) headers['X-Unisport-Session'] = credential;
        const result = await sessionFetch(`${API_BASE}/auth/logout`, { method: 'POST', headers });
        if (!result.ok && result.status !== 401) throw new Error(t('companion.logout_failed'));
        const data = await result.json().catch(() => ({}));
        switchRevoked = data.switch_revoked ?? null;
        if (document.documentElement.dataset.betteriliasCompanion === '1') {
          try { await unisportCompanionRequest({ type: 'UNIBE_LOGOUT', sessionId: cache.getSessionId() }, 10000); } catch { /* Local & upstream already cleared. */ }
        }
        if (data.ilias_logout_confirmed === false) throw new Error(t('companion.logout_partial'));
        return { switchRevoked };
      }

      let companionHandled=false;
      if(document.documentElement.dataset.betteriliasCompanion==='1') {
        try {
          const result=await unisportCompanionRequest<{native_logout_confirmed?:boolean}>({type:'UNIBE_LOGOUT',sessionId:cache.getSessionId()},30000);
          companionHandled=true;
          if(result.native_logout_confirmed===false)throw new Error(t('companion.logout_partial'));
        } catch(error) { if(companionHandled)throw error; }
      }
      if(!companionHandled) {
        const result=await sessionFetch(`${API_BASE}/auth/logout`, { method: 'POST',headers:{'X-ILIAS-Logout':'1'} });
        if(!result.ok && result.status!==401)throw new Error(t('companion.logout_failed'));
        if(hasValidCredential && credential) {
          const disconnected=await fetch(`${API_BASE}/auth/unibe/connection`,{method:'DELETE',credentials:'omit',headers:{'X-Unisport-Session':credential}});
          if(!disconnected.ok)throw new Error(t('companion.logout_failed'));
        }
        const data=await result.json().catch(()=>({}));
        if(data.ilias_logout_confirmed===false)throw new Error(t('companion.logout_partial'));
      }
      return {};
    } finally {
      // Retain the revoked key so a paired device cannot fall back to another
      // active/default desktop session on its next request.
      if (scope.key === cache.getRequestScope().key) {
        cache.invalidateSessionRequests();
        cache.clearSessionContent();
        clearUnisportPrivate();
        for(const key of ['betterilias_unisport_session','betterilias_ilias_source','betterilias_unibe_selected_session'])localStorage.removeItem(key);
        window.dispatchEvent(new Event('unisport-connection-changed'));
        window.dispatchEvent(new Event('betterilias-logged-out'));
        reportAuthEvidence(false, ++requestSequence);
      }
    }
  },

  async getSemesters(semester?: string): Promise<SemesterScreenResponse> {
    const query = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/dashboard/semesters${query}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch semester courses"));
    }
    return res.json();
  },

  async getMyCourses(): Promise<DashboardResponse> {
    const res = await sessionFetch(`${API_BASE}/dashboard/memberships`);
    if (!res.ok) throw new Error(t('my_courses.load_failed'));
    return res.json();
  },

  async getDashboardCourses(): Promise<DashboardResponse> {
    const res = await sessionFetch(`${API_BASE}/dashboard/courses`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch courses"));
    }
    return res.json();
  },

  async getMaterials(courseOrFolderId: string): Promise<CourseMaterialsResponse> {
    const res = await sessionFetch(`${API_BASE}/courses/${encodeURIComponent(courseOrFolderId)}/materials`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch course materials"));
    }
    return res.json();
  },

  async getSessionMaterials(
    courseId: string,
    sessionId: string,
    expandId?: string
  ): Promise<MaterialItem[]> {
    const query = expandId ? `?expand_id=${encodeURIComponent(expandId)}` : '';
    const res = await sessionFetch(
      `${API_BASE}/courses/${encodeURIComponent(courseId)}/sessions/${encodeURIComponent(sessionId)}/materials${query}`
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch session materials"));
    }
    return res.json();
  },


  async getCourseLogs(courseId: string, page: number = 1): Promise<CourseLogsResponse> {
    const res = await sessionFetch(`${API_BASE}/courses/${encodeURIComponent(courseId)}/logs?page=${page}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch course logs"));
    }
    return res.json();
  },

  async getExerciseOverview(exerciseId: string, mode: string = 'all'): Promise<ExerciseOverviewResponse> {
    const res = await sessionFetch(`${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/overview?mode=${encodeURIComponent(mode)}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch exercise overview"));
    }
    return res.json();
  },

  async getExerciseInfo(exerciseId: string): Promise<ExerciseInfoResponse> {
    const res = await sessionFetch(`${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/info`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch exercise info"));
    }
    return res.json();
  },

  async getExerciseSubmissions(exerciseId: string, assId?: string, includeIliasOrder = false): Promise<ExerciseSubmissionsResponse> {
    const params = new URLSearchParams();
    if (assId) params.set('ass_id', assId);
    if (includeIliasOrder) params.set('include_ilias_order', 'true');
    const query = params.size ? `?${params}` : '';
    const res = await sessionFetch(`${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/submissions${query}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch exercise submissions"));
    }
    return res.json();
  },

  async getStudentAssignment(exerciseId: string, assId: string): Promise<StudentAssignmentDetail> {
    const res = await sessionFetch(`${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignment/${encodeURIComponent(assId)}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch student assignment detail"));
    }
    return res.json();
  },

  async uploadStudentAssignmentFile(
    exerciseRefId: string,
    assId: string,
    file: File
  ): Promise<StudentAssignmentDetail> {
    const formData = new FormData();
    formData.append('file', file);
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseRefId)}/assignment/${encodeURIComponent(assId)}/upload`,
      {
        method: 'POST',
        body: formData,
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to upload submission file"));
    }
    return res.json();
  },

  async deleteStudentAssignmentFile(
    exerciseId: string,
    assId: string,
    deliveredId: string
  ): Promise<StudentAssignmentDetail> {
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignment/${encodeURIComponent(assId)}/submission/${encodeURIComponent(deliveredId)}`,
      {
        method: 'DELETE',
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to delete submission file"));
    }
    return res.json();
  },

  async createStudentTeam(
    exerciseId: string,
    assId: string
  ): Promise<StudentAssignmentDetail> {
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignment/${encodeURIComponent(assId)}/team/create`,
      { method: 'POST' }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Fehler beim Erstellen des Teams"));
    }
    return res.json();
  },

  async getTeamCandidates(
    exerciseId: string,
    assId: string
  ): Promise<TeamCandidatesResponse> {
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignment/${encodeURIComponent(assId)}/team/candidates`
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Fehler beim Laden der Kursteilnehmenden"));
    }
    return res.json();
  },

  async addStudentTeamMembers(
    exerciseId: string,
    assId: string,
    payload: { user_ids?: string[]; user_logins?: string[] }
  ): Promise<StudentAssignmentDetail> {
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignment/${encodeURIComponent(assId)}/team/add`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Fehler beim Hinzufügen von Teammitgliedern"));
    }
    return res.json();
  },

  async removeStudentTeamMembers(
    exerciseId: string,
    assId: string,
    memberIds: string[]
  ): Promise<StudentAssignmentDetail> {
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignment/${encodeURIComponent(assId)}/team/remove`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ member_ids: memberIds }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Fehler beim Entfernen von Teammitgliedern"));
    }
    return res.json();
  },

  async deleteStudentTeam(
    exerciseId: string,
    assId: string
  ): Promise<StudentAssignmentDetail> {
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignment/${encodeURIComponent(assId)}/team`,
      { method: 'DELETE' }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Fehler beim Löschen des Teams"));
    }
    return res.json();
  },


  getTAExportZipUrl(exerciseId: string, assId: string, taId?: string): string {
    const params = new URLSearchParams();
    if (taId) params.append('ta_id', taId);
    return `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignments/${encodeURIComponent(assId)}/export-zip?${params.toString()}`;
  },

  async previewFeedbackImport(
    exerciseId: string,
    assId: string,
    file: File | Blob
  ): Promise<FeedbackImportPreviewResponse> {
    const formData = new FormData();
    formData.append('file', file);
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignments/${encodeURIComponent(assId)}/feedback-import/preview`,
      {
        method: 'POST',
        body: formData,
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t('Vorschau für Feedback-Import fehlgeschlagen'));
    }
    return res.json();
  },

  async commitFeedbackImport(
    exerciseId: string,
    assId: string,
    req: FeedbackImportCommitRequest
  ): Promise<FeedbackImportCommitResponse> {
    const scope = cache.getRequestScope();
    feedbackFilesCache.invalidate(exerciseId, assId);
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignments/${encodeURIComponent(assId)}/feedback-import/commit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t('Feedback-Import fehlgeschlagen'));
    }
    const result = await res.json();
    if (!scope.signal.aborted) feedbackFilesCache.invalidate(exerciseId, assId);
    return result;
  },

  async applyTAAllocation(
    exerciseId: string,
    assId: string,
    req: ApplyAllocationRequest
  ): Promise<ApplyAllocationResponse> {
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/assignments/${encodeURIComponent(assId)}/allocation/apply`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || err.message || 'Failed to apply TA allocation');
    }
    return res.json();
  },

  async gradeSubmission(
    exerciseId: string,
    memberId: string,
    data: GradeSubmissionRequest
  ): Promise<GradeSubmissionResponse> {
    const res = await sessionFetch(`${API_BASE}/exercises/${encodeURIComponent(exerciseId)}/submissions/${encodeURIComponent(memberId)}/grade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to save grade"));
    }
    return res.json();
  },

  async getFeedbackFiles(
    exerciseRefId: string,
    memberId: string,
    assId?: string,
    feedbackUrl?: string
  ): Promise<FeedbackFilesResponse> {
    return feedbackFilesCache.read(feedbackFilesKey(exerciseRefId, memberId, assId), async () => {
      const params = new URLSearchParams();
      if (assId) params.set('ass_id', assId);
      if (feedbackUrl) params.set('feedback_url', feedbackUrl);
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await sessionFetch(
        `${API_BASE}/exercises/${encodeURIComponent(exerciseRefId)}/submissions/${encodeURIComponent(memberId)}/feedback-files${qs}`
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(apiError(err) || t("Failed to fetch feedback files"));
      }
      return res.json();
    });
  },

  async uploadFeedbackFile(
    exerciseRefId: string,
    memberId: string,
    file: File,
    assId?: string,
    feedbackUrl?: string
  ): Promise<FeedbackFilesResponse> {
    const scope = cache.getRequestScope();
    feedbackFilesCache.invalidate(exerciseRefId, assId, memberId);
    const formData = new FormData();
    formData.append('file', file);
    if (assId) {
      formData.append('ass_id', assId);
    }
    if (feedbackUrl) {
      formData.append('feedback_url', feedbackUrl);
    }
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseRefId)}/submissions/${encodeURIComponent(memberId)}/feedback-files`,
      {
        method: 'POST',
        body: formData,
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to upload feedback file"));
    }
    const data = await res.json();
    await feedbackFilesCache.write(feedbackFilesKey(exerciseRefId, memberId, assId), data, scope);
    return data;
  },

  async deleteFeedbackFile(
    exerciseRefId: string,
    memberId: string,
    fileId: string,
    assId?: string,
    feedbackUrl?: string
  ): Promise<FeedbackFilesResponse> {
    const scope = cache.getRequestScope();
    feedbackFilesCache.invalidate(exerciseRefId, assId, memberId);
    const params = new URLSearchParams();
    if (assId) params.set('ass_id', assId);
    if (feedbackUrl) params.set('feedback_url', feedbackUrl);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await sessionFetch(
      `${API_BASE}/exercises/${encodeURIComponent(exerciseRefId)}/submissions/${encodeURIComponent(memberId)}/feedback-files/${encodeURIComponent(fileId)}${qs}`,
      {
        method: 'DELETE',
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to delete feedback file"));
    }
    const data = await res.json();
    await feedbackFilesCache.write(feedbackFilesKey(exerciseRefId, memberId, assId), data, scope);
    return data;
  },

  async getPodcasts(refId: string): Promise<PodcastSeriesResponse> {
    const res = await sessionFetch(`${API_BASE}/podcasts/${encodeURIComponent(refId)}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiError(err) || t("Failed to fetch podcasts"));
    }
    return res.json();
  },

  getDownloadUrl(refId: string, customUrl?: string): string {
    const params = new URLSearchParams();
    params.set('lang', getLanguage());
    if (customUrl) params.set('custom_url', customUrl);
    const qs = params.toString() ? `?${params.toString()}` : '';
    return `${API_BASE}/materials/${encodeURIComponent(refId)}/download${qs}`;
  },

  // ---------------------------------------------------------
  // TA Exercise Editor Methods
  // ---------------------------------------------------------
  async getTAAssignments(exerciseId: string): Promise<TAAssignmentListResponse> {
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignments`);
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t("Übungsliste konnte nicht geladen werden"));
    }
    return res.json();
  },

  async updateTAAssignmentOrder(
    exerciseId: string,
    orders: Record<string, number>
  ): Promise<TAAssignmentListResponse> {
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignments/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orders }),
    });
    if (!res.ok) throw new Error(t("Reihenfolge konnte nicht gespeichert werden"));
    return res.json();
  },

  async getTAAssignmentDetail(
    exerciseId: string,
    assId?: string | null,
    typeId: number = 1
  ): Promise<TAAssignmentDetailResponse> {
    const params = new URLSearchParams();
    if (assId) params.append('ass_id', assId);
    params.append('type_id', String(typeId));
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignment-detail?${params.toString()}`);
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t("Übungsdetails konnten nicht geladen werden"));
    }
    return res.json();
  },

  async saveTAAssignment(
    exerciseId: string,
    data: SaveTAAssignmentRequest
  ): Promise<TAAssignmentDetailResponse> {
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignment-detail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw Object.assign(new Error(apiError(error) || t("Übung konnte nicht gespeichert werden")), { status: res.status });
    }
    return res.json();
  },

  async deleteTAAssignment(
    exerciseId: string,
    assId: string
  ): Promise<{ success: boolean; ass_id: string }> {
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignments/${assId}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t("Übung konnte nicht gelöscht werden"));
    }
    return res.json();
  },

  async getTAInstructionFiles(
    exerciseId: string,
    assId: string
  ): Promise<TAInstructionFileItem[]> {
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignments/${assId}/instruction-files`);
    if (!res.ok) throw new Error(t("Anweisungsdateien konnten nicht geladen werden"));
    return res.json();
  },

  async uploadTAInstructionFile(
    exerciseId: string,
    assId: string,
    file: File
  ): Promise<TAInstructionFileItem[]> {
    const formData = new FormData();
    formData.append('file', file);
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignments/${assId}/instruction-files`, {
      method: 'POST',
      body: formData,
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t("Anweisungsdatei konnte nicht hochgeladen werden"));
    }
    return res.json();
  },

  async deleteTAInstructionFile(
    exerciseId: string,
    assId: string,
    fileId: string
  ): Promise<{ success: boolean; file_id: string }> {
    const res = await sessionFetch(`${API_BASE}/exercises/${exerciseId}/ta/assignments/${assId}/instruction-files/${fileId}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error(t("Anweisungsdatei konnte nicht gelöscht werden"));
    return res.json();
  },

  async getPdfInfo(url: string): Promise<{ width?: number; height?: number; aspect_ratio: number; pages: number }> {
    const res = await sessionFetch(`${API_BASE}/pdf/info?url=${encodeURIComponent(url)}`);
    if (!res.ok) return { aspect_ratio: 2.16, pages: 1 };
    return res.json().catch(() => ({ aspect_ratio: 2.16, pages: 1 }));
  },

  // ---------------------------------------------------------
  // Calendar & Timetable Methods
  // ---------------------------------------------------------
  async getCalendar(semester?: string): Promise<SemesterCalendarResponse> {
    const qs = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/calendar${qs}`);
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.load_failed'));
    }
    return res.json();
  },

  async discoverCalendarCourses(signal?: AbortSignal): Promise<SemesterCalendarResponse> {
    const res = await sessionFetch(`${API_BASE}/calendar/discover`, { trackPending: false, signal,
      method: 'POST',
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.load_failed'));
    }
    return res.json();
  },

  async syncCalendar(payload: {
    semester?: string;
    courses: { ref_id: string; title: string; semester?: string; item_type?: string; url?: string }[];
    force_refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<SemesterCalendarResponse> {
    const signal = (payload as { signal?: AbortSignal }).signal;
    const res = await sessionFetch(`${API_BASE}/calendar/sync`, { trackPending: false, signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.sync_failed'));
    }
    return res.json();
  },

  async createScheduleRule(rule: CourseScheduleRuleInput): Promise<SemesterCalendarResponse> {
    const res = await sessionFetch(`${API_BASE}/calendar/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.rule.save_failed'));
    }
    return res.json();
  },

  async updateScheduleRule(ruleId: string, rule: CourseScheduleRuleInput): Promise<SemesterCalendarResponse> {
    const res = await sessionFetch(`${API_BASE}/calendar/rules/${encodeURIComponent(ruleId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.rule.save_failed'));
    }
    return res.json();
  },

  async duplicateScheduleRule(ruleId: string, semester?: string): Promise<SemesterCalendarResponse> {
    const qs = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/calendar/rules/${encodeURIComponent(ruleId)}/duplicate${qs}`, {
      method: 'POST',
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.rule.save_failed'));
    }
    return res.json();
  },

  async deleteScheduleRule(ruleId: string, semester?: string): Promise<SemesterCalendarResponse> {
    const qs = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/calendar/rules/${encodeURIComponent(ruleId)}${qs}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.rule.delete_failed'));
    }
    return res.json();
  },

  async updateCourseColor(courseRefId: string, color: string, semester?: string): Promise<SemesterCalendarResponse> {
    const qs = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/calendar/courses/${encodeURIComponent(courseRefId)}/color${qs}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ color }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.load_failed'));
    }
    return res.json();
  },

  async updateCourseIgnoreSchedule(courseRefId: string, ignored: boolean, semester?: string): Promise<SemesterCalendarResponse> {
    const qs = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/calendar/courses/${encodeURIComponent(courseRefId)}/ignore-schedule${qs}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ignored }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.load_failed'));
    }
    return res.json();
  },

  async updateHiddenCalendarCourses(hiddenCourseIds: string[], semester?: string): Promise<SemesterCalendarResponse> {
    const qs = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/calendar/hidden-courses${qs}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden_course_ids: hiddenCourseIds }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.load_failed'));
    }
    return res.json();
  },

  async importCourseIcs(payload: {
    course_ref_id: string;
    course_title: string;
    semester?: string;
    ics_text: string;
  }): Promise<CourseCalendarInfo> {
    const res = await sessionFetch(`${API_BASE}/calendar/import-ics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.import_ics.failed'));
    }
    return res.json();
  },

  async rotateCalendarSubscription(semester?: string): Promise<CalendarSubscriptionResponse> {
    const qs = semester ? `?semester=${encodeURIComponent(semester)}` : '';
    const res = await sessionFetch(`${API_BASE}/calendar/subscription/rotate${qs}`, {
      method: 'POST',
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.subscription.failed'));
    }
    return res.json();
  },

  async revokeCalendarSubscription(): Promise<{ success: boolean }> {
    const res = await sessionFetch(`${API_BASE}/calendar/subscription`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(apiError(error) || t('calendar.subscription.failed'));
    }
    return res.json();
  },

  getCalendarExportUrl(semester?: string, courseIds?: string[]): string {
    const params = new URLSearchParams();
    if (semester) params.set('semester', semester);
    if (courseIds && courseIds.length > 0) params.set('course_ids', courseIds.join(','));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return `${API_BASE}/calendar/export.ics${qs}`;
  },
};
