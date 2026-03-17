import * as fs from 'fs';
import * as path from 'path';

const CREDENTIALS_PATH = '/mnt/claude-credentials/.credentials.json';

export function readCurrentToken(): string | null {
  // Prefer explicit token env var
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return process.env.CLAUDE_CODE_OAUTH_TOKEN;
  }

  // Check for full credentials JSON env var (Docker sandbox)
  if (process.env.CLAUDE_CREDENTIALS_JSON) {
    try {
      const credentials = JSON.parse(process.env.CLAUDE_CREDENTIALS_JSON);
      const token =
        credentials.claudeAiOauth?.accessToken ||
        credentials.claudeAiOAuthToken ||
        credentials.oauthToken ||
        credentials.access_token;
      if (token) return token;
    } catch (e) {
      console.warn('Failed to parse CLAUDE_CREDENTIALS_JSON:', e);
    }
  }

  try {
    if (!fs.existsSync(CREDENTIALS_PATH)) {
      return null;
    }

    const data = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
    const credentials = JSON.parse(data);

    // Try multiple field names in order (nested and flat)
    const token =
      credentials.claudeAiOauth?.accessToken ||
      credentials.claudeAiOAuthToken ||
      credentials.oauthToken ||
      credentials.access_token;

    return token || null;
  } catch (e) {
    console.error('Failed to read credentials:', e);
    return null;
  }
}

export function startCredentialWatcher(onChange: (token: string | null) => void): fs.FSWatcher | null {
  let lastToken: string | null = null;

  const checkAndNotify = () => {
    const currentToken = readCurrentToken();
    if (currentToken !== lastToken) {
      lastToken = currentToken;
      onChange(currentToken);
    }
  };

  // Initial check
  checkAndNotify();

  // Watch for changes - watch the directory instead if file doesn't exist
  try {
    const credentialsDir = path.dirname(CREDENTIALS_PATH);
    const watcher = fs.watch(credentialsDir, (eventType, filename) => {
      if (filename === '.credentials.json') {
        // Debounce file watch events
        setTimeout(checkAndNotify, 100);
      }
    });
    return watcher;
  } catch (e) {
    console.warn('Could not watch credentials file:', e);
    return null;
  }
}
