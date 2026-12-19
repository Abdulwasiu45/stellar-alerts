'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { EmailTemplatePreview } from '@/components/dashboard';
import { MfaModal } from '@/components/dashboard/MfaModal';
import { TransferOwnershipModal } from '@/components/settings/TransferOwnershipModal';
import { TelegramConnectCard } from '@/components/settings/TelegramConnectCard';
import { useEmailTemplatePreference } from '@/hooks/useEmailTemplatePreference';
import { useWorkspaceMode } from '@/lib/workspace-mode';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

type SettingsTab = 'profile' | 'alerts' | 'receipts' | 'security';

export default function SettingsPage() {
  const { data: session } = useSession();
  const { activeWorkspace, experienceMeta, displayName, updateProfile } = useWorkspaceMode();

  const [activeTab, setActiveTab] = useState<SettingsTab>('alerts');
  const [nameInput, setNameInput] = useState(displayName ?? '');
  const [profileStatus, setProfileStatus] = useState<string | null>(null);
  const [telegramChatId, setTelegramChatId] = useState('');
  const [emailEnabled, setEmailEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [isMfaOpen, setIsMfaOpen] = useState(false);

  const {
    template: savedEmailTemplate,
    saveTemplate: saveEmailTemplate,
  } = useEmailTemplatePreference(session?.accessToken);

  useEffect(() => {
    if (displayName && !nameInput) setNameInput(displayName);
  }, [displayName, nameInput]);

  const authHeaders = useCallback(() => {
    const headers: Record<string, string> = {};
    if (session?.accessToken) headers['Authorization'] = `Bearer ${session.accessToken}`;
    return headers;
  }, [session]);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setProfileStatus(null);
    const ok = await updateProfile({ displayName: nameInput.trim() || null });
    setSaving(false);
    setProfileStatus(ok ? 'Profile updated.' : 'Could not update profile.');
  };

  const handleSavePreferences = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch(`${API_BASE_URL}/notifications/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          telegramChatId: telegramChatId.trim() || undefined,
          emailEnabled,
        }),
      });
      const ok = res.ok;
      const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      setStatus({
        ok,
        message: ok
          ? (data.message ?? 'Alert preferences saved.')
          : (data.error ?? 'Failed to save preferences.'),
      });
    } catch {
      setStatus({ ok: false, message: 'Could not reach API server.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8 max-w-5xl">
      <div>
        <h1 className="text-3xl font-extrabold text-white tracking-tight">Receipts &amp; Settings</h1>
        <Link href="/settings/experiences" className="text-cyan-300 underline">Experience grants</Link>
        <p className="text-gray-400 text-sm mt-1">
          Manage your profile, Telegram &amp; email alerts, receipt templates, and account security.
        </p>
      </div>

      {/* Tab Navigation */}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Settings sections">
        {(
          [
            { id: 'alerts', label: 'Alerts & Telegram' },
            { id: 'receipts', label: 'Email Receipts' },
            { id: 'profile', label: 'Profile & Workspace' },
            { id: 'security', label: 'Security & 2FA' },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            data-testid={`settings-tab-${tab.id}`}
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 rounded-xl text-xs font-semibold border transition-colors cursor-pointer ${
              activeTab === tab.id
                ? 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35'
                : 'bg-white/5 text-gray-400 border-white/10 hover:text-white hover:bg-white/10'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Alerts & Telegram Tab */}
      {activeTab === 'alerts' && (
        <form
          onSubmit={handleSavePreferences}
          className="bg-[#0c0c14]/80 backdrop-blur-md rounded-3xl border border-white/10 p-7 space-y-5 max-w-2xl"
        >
          <h2 className="text-lg font-bold text-white">Notification Channels</h2>

          <TelegramConnectCard
            manualChatId={telegramChatId}
            onManualChatIdChange={setTelegramChatId}
          />

          <div className="flex items-center justify-between p-4 rounded-2xl bg-[#0f0f1a] border border-white/10">
            <div>
              <div className="text-sm font-medium text-white">Email Payment Receipts</div>
              <div className="text-xs text-slate-400">Receive a formatted receipt whenever funds arrive</div>
            </div>
            <input
              type="checkbox"
              checked={emailEnabled}
              onChange={(e) => setEmailEnabled(e.target.checked)}
              className="w-4 h-4 rounded accent-cyan-600 bg-[#0f0f1a] border-slate-700"
            />
          </div>

          {status && (
            <div
              className={`p-3 rounded-xl text-xs ${
                status.ok
                  ? 'bg-emerald-950/40 border border-emerald-500/30 text-emerald-300'
                  : 'bg-red-950/40 border border-red-500/30 text-red-300'
              }`}
              role="status"
            >
              {status.message}
            </div>
          )}

          <button
            type="submit"
            disabled={saving}
            className="w-full py-3 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-400 hover:to-blue-500 text-white font-bold text-sm shadow-lg transition-all cursor-pointer disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save Preferences'}
          </button>
        </form>
      )}

      {/* Email Receipts Tab */}
      {activeTab === 'receipts' && (
        <div className="bg-[#0c0c14]/80 backdrop-blur-md rounded-3xl border border-white/10 p-7">
          <h2 className="text-lg font-bold text-white mb-4">Email Receipt Template</h2>
          <EmailTemplatePreview
            initialTemplate={savedEmailTemplate ?? undefined}
            onSaveTemplate={saveEmailTemplate}
          />
        </div>
      )}

      {/* Profile & Workspace Tab */}
      {activeTab === 'profile' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form
            onSubmit={handleSaveProfile}
            className="bg-[#0c0c14]/80 backdrop-blur-md rounded-3xl border border-white/10 p-7 space-y-5"
          >
            <h2 className="text-lg font-bold text-white">Your Profile</h2>
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1">
                Display Name
              </label>
              <input
                type="text"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                placeholder="Your name"
                className="w-full px-4 py-2.5 rounded-xl bg-[#0f0f1a] border border-white/10 text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/60 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1">
                Email
              </label>
              <input
                type="text"
                disabled
                value={session?.user?.email ?? ''}
                className="w-full px-4 py-2.5 rounded-xl bg-white/5 border border-white/10 text-gray-400 text-sm font-mono"
              />
            </div>
            {profileStatus && (
              <p role="status" className="text-xs text-cyan-300">
                {profileStatus}
              </p>
            )}
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-400 hover:to-blue-500 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
            >
              Save Profile
            </button>
          </form>

          <div className="bg-[#0c0c14]/80 backdrop-blur-md rounded-3xl border border-white/10 p-7 space-y-4">
            <h2 className="text-lg font-bold text-white">Active Workspace</h2>
            <div className="space-y-3 text-sm">
              <div className="flex items-center justify-between py-2 border-b border-white/10">
                <span className="text-gray-400">Workspace</span>
                <span className="font-semibold text-white">{activeWorkspace.name}</span>
              </div>
              <div className="flex items-center justify-between py-2 border-b border-white/10">
                <span className="text-gray-400">Type</span>
                <span className="capitalize text-gray-200">{activeWorkspace.type}</span>
              </div>
              <div className="flex items-center justify-between py-2 border-b border-white/10">
                <span className="text-gray-400">Your Role</span>
                <span className="capitalize font-semibold text-cyan-300">{activeWorkspace.membershipRole}</span>
              </div>
              <div className="flex items-center justify-between py-2">
                <span className="text-gray-400">Active Experience</span>
                <span className={`px-2.5 py-0.5 rounded-full border text-xs font-semibold ${experienceMeta.badgeClass}`}>
                  {experienceMeta.label}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Security & 2FA Tab */}
      {activeTab === 'security' && (
        <div className="bg-[#0c0c14]/80 backdrop-blur-md rounded-3xl border border-white/10 p-7 space-y-5 max-w-2xl">
          <div>
            <h2 className="text-lg font-bold text-white">Account Security</h2>
            <p className="text-xs text-gray-400 mt-1">
              Protect your account and notification settings with TOTP two-factor authentication.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-2xl bg-[#0f0f1a] border border-white/10">
            <div>
              <div className="text-sm font-semibold text-white">Two-Factor Authentication (TOTP)</div>
              <div className="text-xs text-gray-400 mt-0.5">
                Use Google Authenticator, Authy, or 1Password for extra login &amp; preference protection.
              </div>
            </div>
            <button
              type="button"
              onClick={() => setIsMfaOpen(true)}
              data-testid="open-mfa-modal-btn"
              className="px-4 py-2 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-xs font-semibold text-cyan-200 transition-colors cursor-pointer shrink-0"
            >
              Configure 2FA
            </button>
          </div>
        </div>
      )}

      {activeTab === 'security' && <TransferOwnershipModal key={activeWorkspace.id} />}
      <MfaModal isOpen={isMfaOpen} onClose={() => setIsMfaOpen(false)} />
    </div>
  );
}
