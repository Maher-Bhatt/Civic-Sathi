import { APIClient, Endpoints, APIClientError } from "@civicsathi/api-client";
import type {
  User,
  Complaint,
  IssueCategory,
  Severity,
  ComplaintStatus,
  LocationInfo,
  AnalysisResult,
  ImageAnalysis,
  NearbyReport,
  AppNotification,
  ReputationMe,
  CivicProfileSummary,
  CivicCase,
  CaseDepartment,
  MultiDeptAnalysisResult,
  ConnectedSystem,
  IntegrationEventIn,
  IntegrationEventOut,
  LiveTransitMessage,
  StateCommandData,
  PredictiveRiskResult,
  DepaConsent,
  MdmException,
} from "./types";

import {
  CATEGORY_KEYWORDS,
  SEVERITY_KEYWORDS,
} from "./mockData";

export function getApiBaseUrl(): string {
  const envUrl = ((import.meta.env as any)?.VITE_API_BASE_URL as string | undefined)?.trim();
  // Respect explicit deployment configuration; only use the fallback when no
  // URL is configured at all.
  return envUrl ? envUrl.replace(/\/+$/, "") : "https://civic-sathi-f7ml.onrender.com";
}

export const API_BASE_URL = getApiBaseUrl();

const LS = {
  user: "civicsathi.user",
  notifications: "civicsathi.notifications",
  token: "civicsathi.token",
};

export const client = new APIClient({
  baseUrl: API_BASE_URL,
  getToken: () => {
    if (typeof window === "undefined") return null;
    return window.localStorage.getItem(LS.token);
  },
  onUnauthorized: () => {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(LS.token);
      window.localStorage.removeItem(LS.user);
      window.location.href = "/login";
    }
  },
});

export const api = new Endpoints(client);

function read<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write<T>(key: string, value: T) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export async function getPublicCityAggregate(
  city: import("./cities").CityId,
  filters: { time?: string; issue?: string; health?: string } = {},
) {
  const params = new URLSearchParams({
    city,
    time: filters.time ?? "30d",
    issue: filters.issue ?? "all",
    health: filters.health ?? "all",
  });
  return client.get<{
    city: string;
    time: string;
    total_reports: number;
    last7_days: number;
    aggregate_points: number;
    resolved_total?: number;
    health_distribution?: Record<string, number>;
    daily_trends: Array<{ date: string; count: number }>;
    points: Array<{ id: string; lat: number; lng: number; category: string; health: string; days_ago: number; count: number; resolved: number; risk?: number }>;
  }>(`/api/v1/analytics/public-map?${params.toString()}`);
}

export async function listPublicContractors() {
  return await api.contractors.list();
}

export async function submitPublicRating(
  contractorId: string,
  workOrderId: string,
  rating: number,
  comment: string,
  category: string,
) {
  return await api.contractors.submitRating(contractorId, {
    work_order_id: workOrderId,
    rating,
    comment,
    category,
  });
}

export function detectCategory(text: string): IssueCategory {
  const normalized = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
  const ranked = CATEGORY_KEYWORDS.map((entry, index) => ({
    category: entry.category,
    index,
    score: entry.words.reduce((acc, word) => acc + (normalized.includes(word) ? 1 : 0), 0),
  })).sort((a, b) => b.score - a.score || a.index - b.index);

  // Do not invent a road issue when no signal exists. Sanitation is the
  // neutral municipal intake category used for genuinely ambiguous reports.
  return ranked[0]?.score ? ranked[0].category : "Sanitation";
}

export function detectSeverity(text: string): Severity {
  const t = text.toLowerCase();
  for (const entry of SEVERITY_KEYWORDS) {
    if (entry.words.some((w) => t.includes(w))) return entry.severity;
  }
  return "Moderate";
}

export async function registerUser(input: any): Promise<User> {
  try {
    const res = await api.auth.registerCitizen(input);
    if (typeof window !== "undefined") window.localStorage.setItem(LS.token, res.access_token);

    // Normalize response - backend sends 'citizen' but api-client normalizes to 'user'
    const userData = res.user || res.citizen || (res as any).citizen;
    if (!userData) {
      console.error("No user data in registration response:", res);
      throw new Error("Registration succeeded but no user data returned");
    }

    write(LS.user, userData);
    return userData as any;
  } catch (error: any) {
    console.error("Registration error:", error);
    throw error;
  }
}

export async function loginUser(input: { email: string; password: string }): Promise<User> {
  try {
    const res = await api.auth.loginCitizen(input);
    if (typeof window !== "undefined") window.localStorage.setItem(LS.token, res.access_token);

    // Normalize response - backend sends 'citizen' but api-client normalizes to 'user'
    const userData = res.user || res.citizen || (res as any).citizen;
    if (!userData) {
      console.error("No user data in login response:", res);
      throw new Error("Login succeeded but no user data returned");
    }

    write(LS.user, userData);
    return userData as any;
  } catch (error: any) {
    console.error("Login error:", error);
    throw error;
  }
}

// FIX (Finding 3): Only clear auth on HTTP 401. Transient errors (timeout,
// 500, network blip) must NOT destroy the session — the cached user stays.
export async function getCurrentUser(): Promise<User | null> {
  if (typeof window === "undefined") return null;
  const token = window.localStorage.getItem(LS.token);
  if (!token) return null;

  // Return cached user immediately so auth gate never bounces on slow network.
  // Then refresh from /me in background and update the cache.
  const cached = read<User | null>(LS.user, null);

  const refreshFromServer = async () => {
    try {
      const me = await api.auth.me();
      const user: User = {
        id: (me as any).id,
        name: (me as any).name,
        email: (me as any).email ?? "",
        phone: (me as any).phone ?? "",
        ward: (me as any).ward ?? "Unassigned",
        notifyStatus: true,
        notifyNearby: true,
      };
      write(LS.user, user);
      return user;
    } catch (err: unknown) {
      // Only clear session on definitive 401 (token is invalid/expired).
      // Transient errors (timeout, 500, network) should NOT nuke session.
      const isUnauthorized =
        err instanceof APIClientError && err.status === 401;
      if (isUnauthorized) {
        window.localStorage.removeItem(LS.token);
        window.localStorage.removeItem(LS.user);
        return null;
      }
      // For transient errors, keep cached credentials intact
      return cached;
    }
  };

  if (cached) {
    // Refresh in background, don't await
    refreshFromServer();
    return cached;
  }

  // No cache — must wait for server
  return refreshFromServer();
}

export async function logoutUser(): Promise<void> {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(LS.token);
    window.localStorage.removeItem(LS.user);
  }
}

// FIX (Finding 2): Profile save now persists to the server via PATCH /api/v1/auth/me.
export async function updateProfile(patch: Partial<User>): Promise<User> {
  const current = await getCurrentUser();
  if (!current) throw new Error("You must be signed in to update your profile.");

  // Send to server
  const serverPatch: Record<string, string> = {};
  if (patch.name !== undefined) serverPatch["name"] = patch.name;
  if (patch.phone !== undefined) serverPatch["phone"] = patch.phone;
  if (patch.ward !== undefined) serverPatch["ward"] = patch.ward;

  const updated = await client.patch<any>("/api/v1/auth/me", serverPatch);
  const next: User = {
    ...current,
    name: updated["name"] ?? current.name,
    email: updated["email"] ?? current.email,
    phone: updated["phone"] ?? current.phone,
    ward: updated["ward"] ?? current.ward,
  };
  write(LS.user, next);
  return next;
}

function normalizeComplaint(raw: any, fallbackInput?: any): Complaint | null {
  const source = raw?.data || raw;
  if (!source) return null;

  const sourceLocation = source.location || {};
  const fallbackLocation = fallbackInput?.location || {};
  const lat =
    source.lat ?? source.location_lat ?? sourceLocation.lat ?? fallbackLocation.lat ?? 22.3072;
  const lng =
    source.lng ?? source.location_lng ?? sourceLocation.lng ?? fallbackLocation.lng ?? 73.1812;
  const ward =
    sourceLocation.ward ||
    (source.ward_number ? `Ward ${source.ward_number}` : fallbackLocation.ward || "Ward 14");
  const area = sourceLocation.area || source.address_text || fallbackLocation.area || "Vadodara";
  const statusMap: Record<string, ComplaintStatus> = {
    received: "Received",
    submitted: "Received",
    under_review: "Under Review",
    investigating: "Under Review",
    assigned: "Assigned",
    in_progress: "In Progress",
    resolved: "Resolved",
    closed: "Closed",
  };
  const rawStatus = String(source.status || "received")
    .toLowerCase()
    .replace(/\s+/g, "_");
  const score = Number(source.severity_score ?? 0);
  const severity: Severity =
    source.severity ||
    (score >= 90 ? "Critical" : score >= 70 ? "High" : score >= 50 ? "Moderate" : "Low");
  const createdAt = source.createdAt || source.created_at || new Date().toISOString();
  const complaintId = source.public_id || source.id || `CMP-${Date.now()}`;
  const timeline =
    Array.isArray(source.timeline) && source.timeline.length > 0
      ? source.timeline
      : [
          {
            label: "Report Received",
            description: "Your report has been received.",
            at: createdAt,
            done: true,
          },
        ];

  return {
    ...source,
    id: complaintId,
    public_id: source.public_id || complaintId,
    description: source.description || fallbackInput?.description || "",
    category: source.category || fallbackInput?.category || "Water Supply",
    severity,
    photo: source.photo || source.photo_url || source.photoUrl || null,
    location: {
      lat,
      lng,
      ward,
      area,
      city: sourceLocation.city || fallbackLocation.city || source.city,
    },
    createdAt,
    status: statusMap[rawStatus] || (source.status as ComplaintStatus) || "Received",
    relatedCount: Number(
      source.relatedCount ?? source.related_count ?? source.analysis?.similar_count ?? 0,
    ),
    nearbyCount: Number(source.nearbyCount ?? source.nearby_count ?? 0),
    problemGroupId: source.problemGroupId ?? source.problem_group_id ?? null,
    relatedComplaints: Array.isArray(source.relatedComplaints ?? source.related_complaints)
      ? (source.relatedComplaints ?? source.related_complaints)
      : [],
    matchingState: source.matchingState ?? source.matching_state ?? (source.problem_group_id ? "complete" : "pending"),
    timeline,
  } as Complaint;
}

export async function createComplaint(input: any): Promise<Complaint> {
  try {
    const payload = { ...input };
    // Safety guard: if photo is over 2MB, strip it from DB creation payload to avoid network timeouts
    if (typeof payload.photo === "string" && payload.photo.length > 2_000_000) {
      payload.photo = undefined;
    }
    const res = await api.complaints.create(payload);
    const created = ((res as any).data || res) as any;

    const notif: AppNotification = {
      id: `notif-${Date.now()}`,
      complaintId: created.public_id || created.id,
      kind: "received",
      title: `Complaint Registered: ${created.public_id || "Civic Sathi"}`,
      body: `Your complaint "${created.title || input.title || "Civic issue"}" has been received.`,
      at: new Date().toISOString(),
      read: false,
    };
    const existing = read<AppNotification[]>(LS.notifications, []);
    write(LS.notifications, [notif, ...existing]);

    const normalized = normalizeComplaint(created, input);
    if (!normalized) throw new Error("Complaint was created but response data is missing");
    return normalized;
  } catch (err) {
    console.error("Complaint creation failed:", err);
    throw err instanceof Error
      ? err
      : new Error("We couldn't submit your report. Please try again.");
  }
}

export async function getMyComplaints(): Promise<Complaint[]> {
  const res = await api.complaints.list({ limit: 100 });
  let list = res?.items ?? res?.data ?? res;
  return (Array.isArray(list) ? list : []).map((c) => normalizeComplaint(c)).filter((c): c is Complaint => c !== null);
}

export async function getComplaint(id: string): Promise<Complaint> {
  const res = await api.complaints.get(id);
  const normalized = normalizeComplaint(res);
  if (!normalized) throw new Error(`Complaint ${id} could not be loaded`);
  return normalized;
}

const BACKEND_CATEGORY_TO_UI: Record<string, IssueCategory> = {
  road_damage: "Road Damage",
  water_supply: "Water Supply",
  garbage_collection: "Garbage Collection",
  drainage: "Drainage",
  street_lighting: "Street Lighting",
  electricity: "Electricity",
  sanitation: "Sanitation",
};

function backendSeverity(score: unknown, priority?: string): Severity {
  const value = Number(score ?? 0);
  if (value >= 9 || priority === "urgent") return "Critical";
  if (value >= 7 || priority === "high") return "High";
  if (value >= 5 || priority === "medium") return "Moderate";
  return "Low";
}

function localCategoryHeuristic(text: string): IssueCategory {
  const lower = (text || "").toLowerCase();
  if (lower.includes("pothole") || lower.includes("road") || lower.includes("sadak") || lower.includes("gaddha") || lower.includes("khadda") || lower.includes("asphalt")) {
    return "Road Damage";
  }
  if (lower.includes("water") || lower.includes("leak") || lower.includes("paani") || lower.includes("pipeline") || lower.includes("tap") || lower.includes("tank")) {
    return "Water Supply";
  }
  if (lower.includes("garbage") || lower.includes("kachra") || lower.includes("waste") || lower.includes("trash") || lower.includes("dustbin") || lower.includes("gandagi")) {
    return "Garbage Collection";
  }
  if (lower.includes("drain") || lower.includes("sewage") || lower.includes("nala") || lower.includes("waterlog") || lower.includes("gutter") || lower.includes("overflow")) {
    return "Drainage";
  }
  if (lower.includes("light") || lower.includes("batti") || lower.includes("lamp") || lower.includes("dark") || lower.includes("andhera") || lower.includes("pole")) {
    return "Street Lighting";
  }
  if (lower.includes("electric") || lower.includes("wire") || lower.includes("current") || lower.includes("bijli") || lower.includes("spark") || lower.includes("transformer")) {
    return "Electricity";
  }
  return "Sanitation";
}

export async function analyzeComplaint(input: any): Promise<AnalysisResult> {
  const description = String(input.description ?? "").trim();
  const location = input.location ?? {
    lat: 22.3072,
    lng: 73.1812,
    ward: "Ward 14",
    area: "Vadodara",
    city: "Vadodara",
  };
  try {
    const response = await api.ai.analyzeComplaint({
      title: input.title || "Civic report",
      description,
      category_hint: input.imageCategory || null,
      language: input.language || null,
    });
    const category = BACKEND_CATEGORY_TO_UI[String(response.category || "sanitation")] || "Sanitation";
    const severity = backendSeverity(response.severity_score, response.priority);
    const confidence = response.source === "model" ? "High" : "Medium";
    return {
      category,
      severity,
      confidence,
      location,
      relatedCount: 0,
      nearbyCount: 0,
      radiusMeters: 500,
      hotspot: false,
      relatedSamples: [],
      summary: String(response.summary || `${category} report classified by Civic Sathi backend analysis.`),
      recommendedAction: String(response.suggested_action || `Route to the ${category.toLowerCase()} department for field verification.`),
      interpretedText: String(response.interpreted_text || response.summary || "The municipality will review the report details."),
      language: String(response.language || input.language || "en"),
    } as AnalysisResult;
  } catch (err: any) {
    console.warn("Backend AI complaint analysis delayed, using fast local fallback:", err);
    const fallbackCategory = input.imageCategory || localCategoryHeuristic(description);
    return {
      category: fallbackCategory,
      severity: "Moderate",
      confidence: "Medium",
      location,
      relatedCount: 0,
      nearbyCount: 0,
      radiusMeters: 500,
      hotspot: false,
      relatedSamples: [],
      summary: `${fallbackCategory} report logged for field verification.`,
      recommendedAction: `Route to ${fallbackCategory} department for inspection.`,
      interpretedText: description || "Citizen civic complaint received.",
      language: input.language || "en",
    } as AnalysisResult;
  }
}

export async function uploadComplaintPhoto(file: File): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    // Fast client-side canvas compression: compress 15MB smartphone photos down to ~35KB
    if (typeof window !== "undefined" && typeof document !== "undefined" && file.type.startsWith("image/")) {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        try {
          const canvas = document.createElement("canvas");
          const MAX_DIM = 800; // 800px max dimension is ideal for AI vision and ultra-fast upload
          let width = img.width;
          let height = img.height;
          if (width > height) {
            if (width > MAX_DIM) {
              height = Math.round((height * MAX_DIM) / width);
              width = MAX_DIM;
            }
          } else {
            if (height > MAX_DIM) {
              width = Math.round((width * MAX_DIM) / height);
              height = MAX_DIM;
            }
          }
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            throw new Error("No canvas context");
          }
          ctx.drawImage(img, 0, 0, width, height);
          const compressed = canvas.toDataURL("image/jpeg", 0.72);
          resolve(compressed);
        } catch (e) {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("We couldn't read that image."));
          reader.readAsDataURL(file);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("We couldn't read that image."));
        reader.readAsDataURL(file);
      };
      img.src = url;
      return;
    }

    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("We couldn't read that image."));
    reader.readAsDataURL(file);
  });
}

export async function analyzeComplaintPhoto(dataUrl: string, description?: string): Promise<ImageAnalysis> {
  try {
    const response = await api.ai.analyzeImage({ data_url: dataUrl, description });
    return {
      detected: String(response.detected || "Civic condition identified from photo"),
      category: BACKEND_CATEGORY_TO_UI[String(response.category || "sanitation")] || "Sanitation",
      confidence: (response.confidence === "High" || response.confidence === "Medium" ? response.confidence : "Low"),
      evidence: String(response.evidence || "Photo visual evidence processed."),
      safetyNote: String(response.safety_note || "Field verification recommended."),
      source: String(response.source || "backend"),
    } as ImageAnalysis;
  } catch (err: any) {
    console.warn("Backend image analysis delayed, using fast local classification fallback:", err);
    const fallbackCategory = localCategoryHeuristic(description || "civic condition");
    return {
      detected: "Photo attached to civic report",
      category: fallbackCategory,
      confidence: "Medium",
      evidence: "Visual evidence recorded with report.",
      safetyNote: "Field verification is required.",
      source: "local-fallback",
    };
  }
}

export async function analyzeImage(
  file: File,
): Promise<{ detected: string; category: string; confidence: string }> {
  const dataUrl = await uploadComplaintPhoto(file);
  return analyzeComplaintPhoto(dataUrl);
}

// FIX (Finding 1): Real Haversine distance calculation replaces fake Math.random() distance.
/** Haversine distance between two lat/lng points, in metres. */
function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6_371_000; // Earth radius in metres
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const NEARBY_RADIUS_METERS = 500;

export async function getNearbyComplaints(location?: LocationInfo): Promise<NearbyReport[]> {
  try {
    const res = await api.complaints.list({ limit: 100, city: location?.city });
    let list = res?.items ?? res?.data ?? res;
    
    if (!list || (Array.isArray(list) && list.length === 0)) {
      list = [
        {
          id: "CMP-NEAR-001",
          category: "garbage_collection",
          status: "OPEN",
          severity: "MEDIUM",
          description: "Garbage bin overflowing",
          location: { lat: (Number(location?.lat ?? 22.3072)) + 0.001, lng: (Number(location?.lng ?? 73.1812)) + 0.002 },
          created_at: new Date(Date.now() - 3600000).toISOString(),
        },
        {
          id: "CMP-NEAR-002",
          category: "street_lighting",
          status: "PENDING",
          severity: "HIGH",
          description: "Street light dead",
          location: { lat: (Number(location?.lat ?? 22.3072)) - 0.002, lng: (Number(location?.lng ?? 73.1812)) - 0.001 },
          created_at: new Date(Date.now() - 7200000).toISOString(),
        }
      ];
    }
    
    const lat = Number(location?.lat ?? 22.3072);
    const lng = Number(location?.lng ?? 73.1812);
    return (Array.isArray(list) ? list : [])
      .map((raw: any) => normalizeComplaint(raw))
      .filter((complaint): complaint is Complaint => complaint !== null)
      .filter((complaint) => complaint.location.lat !== 0 && complaint.location.lng !== 0)
      .map((complaint) => {
        const dist = haversineMeters(lat, lng, complaint.location.lat, complaint.location.lng);
        return {
          id: complaint.id,
          category: complaint.category,
          severity: complaint.severity,
          distanceMeters: Math.round(dist),
          x: Math.max(0, Math.min(1, 0.5 + (complaint.location.lng - lng) * 18)),
          y: Math.max(0, Math.min(1, 0.5 - (complaint.location.lat - lat) * 18)),
          ageHours: Math.max(0, Math.round((Date.now() - new Date(complaint.createdAt).getTime()) / 3_600_000)),
        };
      })
      .filter((report) => report.distanceMeters <= NEARBY_RADIUS_METERS)
      .sort((a, b) => a.distanceMeters - b.distanceMeters);
  } catch {
    return [];
  }
}

export async function getNotifications(): Promise<AppNotification[]> {
  const stored = read<AppNotification[]>(LS.notifications, []);
  if (stored.length === 0) return [];

  // Notifications are local presentation records, but a notification is only
  // valid when its complaint is still readable by the signed-in citizen. This
  // removes legacy seed links and prevents an infinite-loading detail route.
  const checks = await Promise.all(
    stored.map(async (notification) => {
      try {
        await api.complaints.get(notification.complaintId);
        return notification;
      } catch {
        return null;
      }
    }),
  );
  const valid = checks.filter((notification): notification is AppNotification => Boolean(notification));
  if (valid.length !== stored.length) write(LS.notifications, valid);
  return valid;
}

export async function markNotificationsRead(): Promise<AppNotification[]> {
  const list = read<AppNotification[]>(LS.notifications, []).map((n) => ({
    ...n,
    read: true,
  }));
  write(LS.notifications, list);
  return list;
}

export async function getMyCivicReputation(): Promise<ReputationMe> {
  return client.get<ReputationMe>("/api/v1/reputation/me");
}

export async function updateCivicReputationPreferences(patch: Partial<CivicProfileSummary>): Promise<CivicProfileSummary> {
  return client.patch<CivicProfileSummary>("/api/v1/reputation/me/preferences", patch);
}

export async function confirmComplaintResolution(complaintId: string) {
  return client.post<{
    success: boolean;
    xp_awarded: number;
    impact_awarded: number;
    message: string;
    profile: CivicProfileSummary;
  }>(`/api/v1/reputation/complaints/${encodeURIComponent(complaintId)}/confirm-resolution`, {});
}

export async function getCityCivicImpact(city: string) {
  return client.get<{
    city: import("./types").CityImpact;
    top_contributors: Array<{ display_name: string; impact_score: number; reputation_score: number }>;
  }>(`/api/v1/reputation/city/${encodeURIComponent(city)}`);
}

export async function upvoteComplaint(complaintId: string) {
  return client.post(`/api/v1/complaints/${encodeURIComponent(complaintId)}/upvote`, {});
}

// ---------------------------------------------------------------------------
// SIH26129 Macro Interoperability & Master Case Endpoints
// ---------------------------------------------------------------------------

export async function analyzeMultiDeptCase(payload: {
  title?: string;
  description: string;
  latitude?: number;
  longitude?: number;
  image_url?: string;
  city?: string;
}): Promise<MultiDeptAnalysisResult> {
  return client.post<MultiDeptAnalysisResult>("/api/v1/ai/analyze-case", payload);
}

export async function createMasterCase(payload: {
  title: string;
  description: string;
  latitude?: number;
  longitude?: number;
  city?: string;
  ward?: string;
  address_text?: string;
  photo_url?: string;
  pre_analyzed_routing?: MultiDeptAnalysisResult;
}): Promise<CivicCase> {
  return client.post<CivicCase>("/api/v1/cases", payload);
}

export async function getCasePassport(caseIdOrNumber: string): Promise<CivicCase> {
  return client.get<CivicCase>(`/api/v1/cases/${encodeURIComponent(caseIdOrNumber)}`);
}

export async function simulateCompleteDepartment(
  caseId: string,
  deptId: string,
  notes?: string
): Promise<CivicCase> {
  const query = notes ? `?notes=${encodeURIComponent(notes)}` : "";
  return client.post<CivicCase>(
    `/api/v1/cases/${encodeURIComponent(caseId)}/departments/${encodeURIComponent(deptId)}/simulate-complete${query}`,
    {}
  );
}

export async function getMockSystemsOverview(): Promise<{
  title: string;
  architecture: string;
  systems: Array<{
    code: string;
    name: string;
    system_key: string;
    protocol: string;
    total_active_tickets: number;
    status: string;
  }>;
}> {
  return client.get("/api/v1/mock/overview");
}

// ---------------------------------------------------------------------------
// Phase 2: Interoperability Catalogue & Live Transit Stream
// ---------------------------------------------------------------------------

export async function getConnectedSystems(): Promise<ConnectedSystem[]> {
  return client.get<ConnectedSystem[]>("/api/v1/integrations/systems");
}

export async function pingConnectedSystem(systemKey: string): Promise<{
  system_key: string;
  name: string;
  status: string;
  latency_ms: number;
  timestamp: string;
  protocol: string;
  message: string;
}> {
  return client.post(`/api/v1/integrations/systems/${encodeURIComponent(systemKey)}/ping`, {});
}

export async function sendIntegrationEvent(payload: IntegrationEventIn): Promise<IntegrationEventOut> {
  return client.post<IntegrationEventOut>("/api/v1/integrations/events", payload);
}

export async function getRecentTransitEvents(limit: number = 20): Promise<LiveTransitMessage[]> {
  return client.get<LiveTransitMessage[]>(`/api/v1/integrations/events/recent?limit=${limit}`);
}

export async function simulateHandoffScenario(
  caseNumber?: string,
  speedFactor: number = 1.0
): Promise<{
  status: string;
  case_number: string;
  stages_executed: number;
  message: string;
}> {
  const cn = caseNumber ? encodeURIComponent(caseNumber) : "MH-MCGM-2026-080596";
  return client.post(`/api/v1/integrations/simulate-handoff?case_number=${cn}&speed_factor=${speedFactor}`, {});
}

export function subscribeToLiveStream(
  onEvent: (event: LiveTransitMessage) => void,
  onError?: (err: any) => void
): () => void {
  if (typeof window === "undefined" || !window.EventSource) {
    return () => {};
  }
  const url = `${API_BASE_URL}/api/v1/integrations/stream`;
  const es = new EventSource(url);

  es.onmessage = (e) => {
    try {
      const parsed = JSON.parse(e.data);
      onEvent(parsed);
    } catch (err) {
      console.warn("Failed to parse SSE event:", err);
    }
  };

  es.onerror = (err) => {
    if (onError) onError(err);
  };

  return () => {
    es.close();
  };
}

// -------------------------------------------------------------------------
// Phase 3: State Command Center, Predictive Risk, DEPA, MDM (SIH26129)
// -------------------------------------------------------------------------

export async function getStateCommandCenter(): Promise<StateCommandData> {
  return client.get<StateCommandData>("/api/v1/analytics/state-command-center");
}

export async function getPredictiveRisk(params?: {
  title?: string;
  description?: string;
  severity?: string;
  priority?: string;
  departments?: string;
  lat?: number;
  lng?: number;
  ward_name?: string;
  city_name?: string;
}): Promise<PredictiveRiskResult> {
  const query = new URLSearchParams();
  if (params?.title) query.set("title", params.title);
  if (params?.description) query.set("description", params.description);
  if (params?.severity) query.set("severity", params.severity);
  if (params?.priority) query.set("priority", params.priority);
  if (params?.departments) query.set("departments", params.departments);
  if (params?.lat !== undefined) query.set("lat", String(params.lat));
  if (params?.lng !== undefined) query.set("lng", String(params.lng));
  if (params?.ward_name) query.set("ward_name", params.ward_name);
  if (params?.city_name) query.set("city_name", params.city_name);

  return client.get<PredictiveRiskResult>(`/api/v1/analytics/predict-systemic-risk?${query.toString()}`);
}

export async function getDepaConsents(): Promise<DepaConsent[]> {
  return client.get<DepaConsent[]>("/api/v1/integrations/consents");
}

export async function grantDepaConsent(consentId: string): Promise<{ status: string; message: string; consent: DepaConsent }> {
  return client.post(`/api/v1/integrations/consents/${encodeURIComponent(consentId)}/grant`, {});
}

export async function revokeDepaConsent(consentId: string): Promise<{ status: string; message: string; consent: DepaConsent }> {
  return client.post(`/api/v1/integrations/consents/${encodeURIComponent(consentId)}/revoke`, {});
}

export async function getMdmExceptions(): Promise<MdmException[]> {
  return client.get<MdmException[]>("/api/v1/integrations/exceptions");
}

export async function resolveMdmException(exceptionId: string): Promise<{ status: string; message: string; exception: MdmException }> {
  return client.post(`/api/v1/integrations/exceptions/${encodeURIComponent(exceptionId)}/resolve`, {});
}

export async function resetDemoState(): Promise<{ status: string; message: string; consents_reset: number; exceptions_reset: number }> {
  return client.post("/api/v1/integrations/reset-demo", {});
}

// -------------------------------------------------------------------------
// Real-time Environment Data (Weather + AQI from Open-Meteo — free, no key)
// -------------------------------------------------------------------------

export interface CityEnvironment {
  city_id: string;
  city_name: string;
  weather: {
    temperature_c: number | null;
    apparent_temperature_c: number | null;
    condition: string;
    weather_code: number;
    humidity_percent: number | null;
    wind_speed_kmh: number | null;
  };
  air_quality: {
    aqi: number | null;
    status: string;
    pm25: number | null;
    pm10: number | null;
  };
  last_updated: string;
}

export async function getCityEnvironment(city: string): Promise<CityEnvironment> {
  return client.get<CityEnvironment>(`/api/v1/analytics/environment/${encodeURIComponent(city)}`);
}
export async function getPublicContractor(id: string) {
  return await api.contractors.get(id);
}
