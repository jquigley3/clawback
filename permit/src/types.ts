export interface HeaderSpec {
  name: string;          // e.g. "Authorization"
  description: string;   // e.g. "Bearer token with repo:read scope"
  example?: string;      // e.g. "Bearer ghp_..."
}

export interface PermitRequest {
  id: string;
  session_id: string | null;    // NCG session ID, resolved by source IP
  session_name: string | null;
  container_ip: string;
  service_name: string;
  upstream_url: string;
  description: string | null;
  required_headers: string;     // JSON-serialised HeaderSpec[]
  status: 'pending' | 'approved' | 'denied';
  assigned_port: number | null; // set on approval
  denied_reason: string | null;
  created_at: string;
  resolved_at: string | null;
}

// Parsed view with required_headers deserialised
export interface PermitRequestView extends Omit<PermitRequest, 'required_headers'> {
  required_headers: HeaderSpec[];
}
