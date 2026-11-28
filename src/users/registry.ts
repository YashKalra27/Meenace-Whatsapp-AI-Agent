import fs from 'fs';
import path from 'path';

// Who may talk to Meenace. The owner comes from OWNER_PHONE; members are added by the owner (with CONFIRM) and
// kept in users.json. Members get the same Kalvion access as the owner, but their own memory, reminders,
// conversation and settings. Only the owner can relay messages and add or remove members.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const FILE = path.join(DATA_DIR, 'users.json');

export type Role = 'owner' | 'member';
export interface User {
  phone: string;
  name: string;
  role: Role;
  relation?: string;
  added?: number;
}

export const digits = (s: string) => String(s || '').replace(/[^0-9]/g, '');

// Indian numbers are often written without the country code
export function normalisePhone(raw: string): string {
  const d = digits(raw);
  return d.length === 10 ? `91${d}` : d;
}

function load(): User[] {
  try {
    if (fs.existsSync(FILE)) return (JSON.parse(fs.readFileSync(FILE, 'utf-8')).members || []) as User[];
  } catch (err) {
    console.error('Failed to load users:', err);
  }
  return [];
}

let members: User[] = load();

function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ members }, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save users:', err);
  }
}

export function owner(): User | null {
  const phone = digits(process.env.OWNER_PHONE || '');
  return phone ? { phone, name: process.env.OWNER_NAME || 'Yash', role: 'owner' } : null;
}

export function allUsers(): User[] {
  const o = owner();
  return [...(o ? [o] : []), ...members.filter(m => m.phone !== o?.phone)];
}

export function userByPhone(phone: string): User | null {
  const p = digits(phone);
  return allUsers().find(u => u.phone === p) || null;
}

export function findUsers(query: string): User[] {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return [];
  const byPhone = digits(q).length >= 10 ? allUsers().filter(u => u.phone.endsWith(digits(q).slice(-10))) : [];
  if (byPhone.length) return byPhone;
  return allUsers().filter(u => u.name.toLowerCase().includes(q) || q.split(/\s+/).every(w => u.name.toLowerCase().includes(w)));
}

export function addMember(phone: string, name: string, relation?: string): User {
  const p = normalisePhone(phone);
  members = members.filter(m => m.phone !== p);
  const user: User = { phone: p, name: name.trim(), role: 'member', relation: relation?.trim() || undefined, added: Date.now() };
  members.push(user);
  save();
  return user;
}

export function removeMember(phone: string): boolean {
  const before = members.length;
  members = members.filter(m => m.phone !== digits(phone));
  if (members.length !== before) save();
  return members.length !== before;
}

// Tests and the admin API reload after editing the file
export function reloadUsers() {
  members = load();
}
