import { Response } from 'express';
import { AuthRequest } from '../../types/interfaces.js';
import * as xuiService from '../services/xuiService.js';
import { supabaseAdmin, isServiceRoleClientAvailable } from '../../lib/supabase.js';

const MASKED_PASSWORD_SENTINEL = '********';

export interface XuiControllerDeps {
  xui: typeof xuiService;
  dbClient: any;
}

export const resolveBoundStoredXuiSecret = async (
  candidatePanelUrl: string,
  operation: 'test' | 'save',
  dbClient: any = supabaseAdmin,
  xui: Pick<typeof xuiService, 'isSameTrustedPanelDestination' | 'canonicalizeXuiPanelUrl'> = xuiService
): Promise<{ secret: string; trustedPanelUrl: string }> => {
  if (!isServiceRoleClientAvailable(dbClient)) {
    throw new Error('Failed to verify existing 3X-UI panel binding.');
  }

  const { data: doc, error } = await dbClient
    .from('settings')
    .select('data')
    .eq('id', 'xui')
    .maybeSingle();

  if (error) {
    throw new Error('Failed to verify existing 3X-UI panel binding.');
  }

  const existing = (doc?.data && typeof doc.data === 'object' ? doc.data : {}) as Record<string, any>;
  const dbPanelUrl = String(existing.panelUrl || '').trim();
  const dbSecret = String(existing.password || existing.apiToken || '').trim();

  // Never pair a DB-stored secret with an environment panelUrl when DB panelUrl is missing.
  if (dbSecret && !dbPanelUrl) {
    throw new Error(
      'Stored 3X-UI credentials lack a bound panel URL; explicitly provide new 3X-UI credentials.'
    );
  }

  let trustedPanelUrl = '';
  let boundSecret = '';

  if (dbPanelUrl) {
    // DB panelUrl exists: bind strictly to DB credentials only (never mix with env secrets).
    trustedPanelUrl = dbPanelUrl;
    boundSecret = dbSecret;
  } else {
    // Neither DB panelUrl nor DB secret exists: allow bound environment pair only.
    trustedPanelUrl = String(process.env.XUI_PANEL_URL || '').trim();
    boundSecret = String(process.env.XUI_PASSWORD || process.env.XUI_API_TOKEN || '').trim();
  }

  if (!trustedPanelUrl || !xui.isSameTrustedPanelDestination(candidatePanelUrl, trustedPanelUrl)) {
    throw new Error(
      operation === 'test'
        ? 'Explicitly provide new 3X-UI credentials when testing a different or unconfigured panel URL.'
        : 'Explicitly provide new 3X-UI credentials when configuring a new or changed panel URL.'
    );
  }

  if (!boundSecret) {
    throw new Error(
      operation === 'test'
        ? 'API token or password is required to test connection.'
        : 'API token or password is required.'
    );
  }

  return {
    secret: boundSecret,
    trustedPanelUrl: xui.canonicalizeXuiPanelUrl(trustedPanelUrl),
  };
};

export const createXuiControllerHandlers = (deps?: Partial<XuiControllerDeps>) => {
  const xui = deps?.xui || xuiService;
  const dbClient = deps?.dbClient !== undefined ? deps.dbClient : supabaseAdmin;

  const getSettings = async (_req: AuthRequest, res: Response): Promise<void> => {
    try {
      const settings = await xui.getMaskedXuiSettings({ dbClient });
      res.json({ success: true, settings });
    } catch {
      res.status(500).json({ error: 'Failed to load 3X-UI settings.' });
    }
  };

  const getServerStatus = async (_req: AuthRequest, res: Response): Promise<void> => {
    try {
      const status = await xui.getSystemStatus();
      res.json({ success: true, status });
    } catch (error: any) {
      res.status(500).json({ error: xui.sanitizeLogMessage(error?.message || 'Failed to fetch 3X-UI status.') });
    }
  };

  const getInbounds = async (_req: AuthRequest, res: Response): Promise<void> => {
    try {
      const inbounds = await xui.getInbounds();
      res.json({ success: true, inbounds });
    } catch (error: any) {
      res.status(500).json({ error: xui.sanitizeLogMessage(error?.message || 'Failed to fetch 3X-UI inbounds.') });
    }
  };

  const testConnection = async (req: AuthRequest, res: Response): Promise<void> => {
    console.log(`[XUI Controller] testConnection initiated by admin uid: ${req.user?.uid || 'unknown'}`);
    let rawPassword = '';
    try {
      const { panelUrl, username, password } = req.body || {};
      const validatedUrl = xui.validateXuiPanelUrl(panelUrl);

      rawPassword = String(password || '').trim();
      let effectivePassword = rawPassword;
      if (!effectivePassword || effectivePassword === MASKED_PASSWORD_SENTINEL) {
        const bound = await resolveBoundStoredXuiSecret(validatedUrl, 'test', dbClient, xui);
        effectivePassword = bound.secret;
      }

      if (!effectivePassword) {
        res.status(400).json({ error: 'API token or password is required to test connection.' });
        return;
      }

      await xui.testApiConnection({
        panelUrl: validatedUrl,
        apiToken: effectivePassword,
        password: effectivePassword,
        username: String(username || 'admin').trim(),
      });

      res.json({ success: true, connected: true });
    } catch (error: any) {
      const safeMsg = xui.sanitizeLogMessage(error?.message || 'Connection test failed.', [rawPassword]);
      console.error(`[XUI Controller] testConnection failed: ${safeMsg}`);
      res.status(400).json({ error: safeMsg });
    }
  };

  const saveSettings = async (req: AuthRequest, res: Response): Promise<void> => {
    let rawPassword = '';
    try {
      const { panelUrl, username, password, panelName } = req.body || {};
      const validatedUrl = xui.validateXuiPanelUrl(panelUrl);
      const cleanUsername = String(username || 'admin').trim();
      const cleanPanelName = String(panelName || 'Primary Node').trim().slice(0, 120);

      rawPassword = String(password || '').trim();
      let effectivePassword = rawPassword;
      if (!effectivePassword || effectivePassword === MASKED_PASSWORD_SENTINEL) {
        const bound = await resolveBoundStoredXuiSecret(validatedUrl, 'save', dbClient, xui);
        effectivePassword = bound.secret;
      }

      if (!effectivePassword) {
        res.status(400).json({ error: 'API token or password is required.' });
        return;
      }

      let connected = false;
      try {
        await xui.testApiConnection({
          panelUrl: validatedUrl,
          apiToken: effectivePassword,
          password: effectivePassword,
          username: cleanUsername,
        });
        connected = true;
      } catch (testErr: any) {
        console.warn(
          '[XUI Controller] Saved settings connection check failed:',
          xui.sanitizeLogMessage(testErr?.message || testErr, [effectivePassword])
        );
      }

      if (!isServiceRoleClientAvailable(dbClient)) {
        throw new Error('Database admin client unavailable.');
      }

      const { error: saveError } = await dbClient.from('settings').upsert(
        {
          id: 'xui',
          data: {
            panelUrl: validatedUrl,
            apiToken: effectivePassword,
            username: cleanUsername,
            panelName: cleanPanelName,
            status: connected ? 'connected' : 'disconnected',
            lastSync: new Date().toISOString(),
          },
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );

      if (saveError) {
        throw new Error('Failed to save 3X-UI settings.');
      }

      xui.invalidateXuiConfigCache();

      res.json({ success: true, connected });
    } catch (error: any) {
      res.status(400).json({ error: xui.sanitizeLogMessage(error?.message || 'Failed to save 3X-UI settings.', [rawPassword]) });
    }
  };

  const deleteSettings = async (_req: AuthRequest, res: Response): Promise<void> => {
    try {
      if (!isServiceRoleClientAvailable(dbClient)) {
        throw new Error('Database admin client unavailable.');
      }
      await dbClient.from('settings').delete().eq('id', 'xui');
      xui.invalidateXuiConfigCache();
      res.json({ success: true });
    } catch {
      res.status(500).json({ error: 'Failed to remove 3X-UI settings.' });
    }
  };

  const syncClients = async (_req: AuthRequest, res: Response): Promise<void> => {
    try {
      const result = await xui.syncDeleted3XUiClients();
      res.json({ success: true, ...result });
    } catch (error: any) {
      res.status(500).json({ success: false, error: xui.sanitizeLogMessage(error?.message || 'Synchronization failed') });
    }
  };

  return {
    getSettings,
    getServerStatus,
    getInbounds,
    testConnection,
    saveSettings,
    deleteSettings,
    syncClients,
  };
};

const defaultHandlers = createXuiControllerHandlers();

export const getSettings = defaultHandlers.getSettings;
export const getServerStatus = defaultHandlers.getServerStatus;
export const getInbounds = defaultHandlers.getInbounds;
export const testConnection = defaultHandlers.testConnection;
export const saveSettings = defaultHandlers.saveSettings;
export const deleteSettings = defaultHandlers.deleteSettings;
export const syncClients = defaultHandlers.syncClients;
