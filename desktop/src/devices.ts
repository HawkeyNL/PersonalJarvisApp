// Devices table rows from GET /v1/devices (id, name, platform, status,
// created_at). Pure, so it is unit-tested without Vue or Tauri.
import { relativeTime } from "./hubModel.ts";
import { plain } from "./memeStrategies.ts";

/** Platforms whose device key signs approvals; mirrors Core's APPROVER_PLATFORMS. */
export const APPROVER_PLATFORMS = ["ios", "android", "macos"];

export type Device = { id: string; name: string; platform: string; status: string; created_at?: number };

export type DeviceRow = {
  id: string;
  name: string;
  platform: string;
  icon: "phone" | "monitor";
  /** The list has no last-seen time, only when the device was linked. */
  linked: string;
  active: boolean;
  status: string;
  isThis: boolean;
  /** Only a Mac revokes (with Touch ID), and never itself: that is Unlink in
   *  Settings, which also erases the local key. Unknown own id: nothing. */
  canRevoke: boolean;
  /** Core refuses to revoke the last active approver; say so instead of offering it. */
  lastApprover: boolean;
  /** Only the Mac app signs limits for copy trading. */
  signsCopier: boolean;
};

const PLATFORM_LABELS: Record<string, string> = { macos: "macOS", ios: "iOS", android: "Android", windows: "Windows", linux: "Linux" };

export function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

export function deviceRows(devices: Device[], thisDevice: string | null, signer: boolean, now: number): DeviceRow[] {
  const approvers = devices.filter((d) => d.status === "active" && APPROVER_PLATFORMS.includes(d.platform)).length;
  return devices.map((d) => {
    const active = d.status === "active";
    const isThis = d.id === thisDevice;
    const lastApprover = active && APPROVER_PLATFORMS.includes(d.platform) && approvers < 2;
    return {
      id: d.id,
      name: d.name,
      platform: platformLabel(d.platform),
      icon: d.platform === "ios" || d.platform === "android" ? "phone" : "monitor",
      linked: typeof d.created_at === "number" ? relativeTime(new Date(d.created_at * 1000).toISOString(), now) : "",
      active,
      status: active ? "Active" : d.status.charAt(0).toUpperCase() + d.status.slice(1),
      isThis,
      canRevoke: signer && thisDevice !== null && active && !isThis && !lastApprover,
      lastApprover,
      signsCopier: d.platform === "macos",
    };
  });
}

/** A signed approval was sent, but no usable answer came: Core may or may not have done it. */
export class OutcomeUnknownError extends Error {}

/** Core's warning about a revoke that is done, as bounded plain text; null without one. */
export function revokeWarning(answer: unknown): string | null {
  const text = plain((answer as { warning?: unknown } | null)?.warning)?.trim();
  return text ? [...text].slice(0, 300).join("") : null;
}

/** The broker has its own list of trusted keys, which Core cannot change. */
export const copierRevokeText = (id: string) =>
  `If this Mac signed limits for copy trading, they stay valid until you also run this on the Home Node: sudo jarvis devices revoke ${id}`;

const UNCONFIRMED = "The Home Node did not confirm it, so the outcome is unknown.";

/** Why unlinking this device did not finish. */
export function unlinkFailureText(error: unknown): string {
  if (error instanceof OutcomeUnknownError) return `${UNCONFIRMED} This device may already be revoked.`;
  return (error as { status?: unknown } | null)?.status === 409 ? revokeFailureText(error) : "Unlinking did not finish. Try again.";
}

/** Why a password change did not finish. After an error of the server it may be done. */
export const passwordFailureText = (error: unknown): string =>
  error instanceof OutcomeUnknownError || Number((error as { status?: unknown } | null)?.status) >= 500 ? `${UNCONFIRMED} To sign in, try the new password first, then the old one.`
    : "Change not completed. Check your password and confirm with Touch ID.";

/** Why a revoke did not finish; Core answers 409 for the last approver. */
export function revokeFailureText(error: unknown): string {
  if (error instanceof OutcomeUnknownError) return `${UNCONFIRMED} The device may already be revoked; check the list.`;
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 409) return "This is your last approver device. Pair another iOS, Android or macOS device first.";
  return "Revocation not completed. Confirm with Touch ID and try again.";
}
