import { useState } from 'react';
import { ArrowLeft, CircleCheck, LogOut, Pencil, UserRound } from 'lucide-react';
import { useStore } from '../context/StoreContext';
import { useSeo } from '../hooks/useSeo';
import { OtpStep } from '../components/OtpStep';

interface ProfilePageProps {
  onNavigate: (href: string) => void;
}

type EditableField = 'name' | 'whatsapp' | 'email' | 'username' | 'password';

const FIELD_META: Record<EditableField, { label: string; type: string; placeholder: string }> = {
  name: { label: 'Nama lengkap', type: 'text', placeholder: 'Masukkan nama lengkap' },
  whatsapp: { label: 'WhatsApp', type: 'tel', placeholder: '+6281234567890' },
  email: { label: 'Email', type: 'email', placeholder: 'nama@email.com' },
  username: { label: 'Username', type: 'text', placeholder: 'username.baru' },
  password: { label: 'Kata sandi baru', type: 'password', placeholder: 'Minimal 8 karakter' },
};

const RESERVED_USERNAMES = ['admin', 'diginala', 'taken'];

export function ProfilePage({ onNavigate }: ProfilePageProps) {
  const { isAuthenticated, user, updateProfile, logout, showToast } = useStore();
  const [editing, setEditing] = useState<EditableField | null>(null);
  const [value, setValue] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [otpPendingField, setOtpPendingField] = useState<{ field: EditableField; nextValue: string } | null>(null);
  const [formError, setFormError] = useState('');

  useSeo({
    title: 'Profil Akun',
    description: 'Kelola informasi profil, nomor WhatsApp, email, dan keamanan akun Diginala Anda.',
    path: '/profile',
    noIndex: true,
  });

  if (!isAuthenticated) {
    return (
      <main id="main-content" className="max-w-[440px] mx-auto px-4 sm:px-6 py-8 sm:py-12 animate-page-enter">
        <section className="bg-white border border-[#e5e5e5] rounded-lg p-6 sm:p-7 text-center space-y-5">
          <div className="w-12 h-12 rounded-full bg-[#f2f2f2] text-[#171717] mx-auto flex items-center justify-center">
            <UserRound className="w-6 h-6" aria-hidden="true" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-xl font-bold tracking-tight text-[#111111]">Masuk akun</h1>
            <p className="text-sm text-[#525252] leading-relaxed">
              Akses profil, riwayat unduhan produk digital, dan notifikasi pesanan Anda.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => onNavigate('/login?next=%2Fprofile')}
              className="h-10 rounded-lg bg-[#171717] text-white text-sm font-semibold hover:bg-[#262626] transition-colors cursor-pointer"
            >
              Masuk
            </button>
            <button
              type="button"
              onClick={() => onNavigate('/register?next=%2Fprofile')}
              className="h-10 rounded-lg border border-[#d4d4d4] bg-white text-[#111111] text-sm font-semibold hover:bg-[#f2f2f2] transition-colors cursor-pointer"
            >
              Daftar
            </button>
          </div>
        </section>
      </main>
    );
  }

  const startEdit = (field: EditableField) => {
    setFormError('');
    setEditing(field);
    setValue(field === 'password' ? '' : user[field]);
    setConfirmPassword('');
  };

  const handleSaveEditor = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const trimmed = value.trim();

    if (editing === 'name') {
      if (trimmed.length < 2) {
        setFormError('Nama lengkap minimal 2 karakter.');
        return;
      }
      updateProfile({ name: trimmed });
      setEditing(null);
      return;
    }

    if (editing === 'whatsapp') {
      const digits = trimmed.replace(/\D/g, '');
      if (digits.length < 8) {
        setFormError('Masukkan nomor WhatsApp minimal 8 digit.');
        return;
      }
      const normalized = trimmed.startsWith('+')
        ? `+${digits}`
        : digits.startsWith('62')
          ? `+${digits}`
          : `+62${digits.replace(/^0+/, '')}`;
      updateProfile({ whatsapp: normalized });
      setEditing(null);
      return;
    }

    if (editing === 'username') {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{4,29}$/.test(trimmed)) {
        setFormError('Username harus 5–30 karakter (huruf, angka, titik, atau garis bawah).');
        return;
      }
      if (
        trimmed.toLowerCase() !== user.username.toLowerCase() &&
        RESERVED_USERNAMES.includes(trimmed.toLowerCase())
      ) {
        setFormError('Username sudah digunakan.');
        return;
      }
      updateProfile({ username: trimmed });
      setEditing(null);
      return;
    }

    if (editing === 'password') {
      if (value.length < 8) {
        setFormError('Kata sandi minimal 8 karakter.');
        return;
      }
      if (value !== confirmPassword) {
        setFormError('Konfirmasi kata sandi tidak cocok.');
        return;
      }
      setOtpPendingField({ field: 'password', nextValue: value });
      setEditing(null);
      return;
    }

    if (editing === 'email') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        setFormError('Masukkan format email yang valid.');
        return;
      }
      setOtpPendingField({ field: 'email', nextValue: trimmed });
      setEditing(null);
      return;
    }
  };

  return (
    <main
      id="main-content"
      className="max-w-[640px] mx-auto px-4 sm:px-6 pt-3 sm:pt-4 lg:pt-5 pb-4 sm:pb-6 animate-page-enter"
    >
      <section className="bg-white border border-[#e5e5e5] rounded-lg p-5 sm:p-7 space-y-6">
        {otpPendingField ? (
          <div className="space-y-4">
            <h1 className="text-xl font-bold text-[#111111]">
              Verifikasi Perubahan {otpPendingField.field === 'email' ? 'Email' : 'Kata Sandi'}
            </h1>
            <OtpStep
              description="Demi keamanan akun, masukkan kode OTP 6 digit untuk menyelesaikan perubahan ini."
              submitLabel="Verifikasi kode"
              onVerify={() => {
                if (otpPendingField.field === 'email') {
                  updateProfile(
                    { email: otpPendingField.nextValue, emailVerified: true },
                    'Email berhasil diperbarui dan terverifikasi.',
                  );
                } else {
                  showToast('Kata sandi berhasil diperbarui.', 'success');
                }
                setOtpPendingField(null);
              }}
              onCancel={() => setOtpPendingField(null)}
              cancelLabel="Batal"
            />
          </div>
        ) : editing ? (
          <form onSubmit={handleSaveEditor} className="space-y-5">
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#525252] hover:text-[#111111] cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              <span>Kembali ke profil</span>
            </button>

            <h1 className="text-xl font-bold text-[#111111]">Ubah {FIELD_META[editing].label}</h1>

            <div className="space-y-1.5">
              <label htmlFor="profile-editor-input" className="block text-sm font-medium text-[#111111]">
                {FIELD_META[editing].label}
              </label>
              <input
                id="profile-editor-input"
                type={FIELD_META[editing].type}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setFormError('');
                }}
                placeholder={FIELD_META[editing].placeholder}
                required
                className="w-full h-10 px-3 rounded-lg border border-[#d4d4d4] text-sm text-[#111111] placeholder:text-[#6b6b6b] focus:border-[#171717] focus:outline-none"
              />
            </div>

            {editing === 'password' && (
              <div className="space-y-1.5">
                <label htmlFor="profile-editor-confirm" className="block text-sm font-medium text-[#111111]">
                  Ulangi kata sandi baru
                </label>
                <input
                  id="profile-editor-confirm"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    setFormError('');
                  }}
                  placeholder="Ulangi kata sandi baru"
                  required
                  className="w-full h-10 px-3 rounded-lg border border-[#d4d4d4] text-sm text-[#111111] placeholder:text-[#6b6b6b] focus:border-[#171717] focus:outline-none"
                />
              </div>
            )}

            {formError && (
              <p role="alert" className="text-xs font-medium text-[#9a3b26]">
                {formError}
              </p>
            )}

            <button
              type="submit"
              className="w-full h-10 rounded-lg bg-[#171717] text-white text-sm font-semibold hover:bg-[#262626] cursor-pointer"
            >
              Simpan
            </button>
          </form>
        ) : (
          <>
            <div className="flex flex-col items-center text-center gap-2 pb-2">
              <div className="w-16 h-16 rounded-full bg-[#171717] text-white flex items-center justify-center text-2xl font-bold">
                {user.name.charAt(0).toUpperCase()}
              </div>
              <div>
                <h1 className="text-xl font-bold text-[#111111]">{user.name}</h1>
                <p className="text-xs text-[#6b6b6b]">@{user.username}</p>
              </div>
            </div>

            <section aria-label="Informasi akun" className="divide-y divide-[#ededed] border-y border-[#ededed]">
              {([
                { key: 'name', label: 'Nama lengkap', display: user.name },
                { key: 'whatsapp', label: 'WhatsApp', display: user.whatsapp },
                { key: 'email', label: 'Email', display: user.email, verified: user.emailVerified },
                { key: 'username', label: 'Username', display: user.username },
                { key: 'password', label: 'Kata sandi', display: '••••••••' },
              ] as Array<{ key: EditableField; label: string; display: string; verified?: boolean }>).map((row) => (
                <div key={row.key} className="py-3.5 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-[#6b6b6b]">{row.label}</span>
                      {row.verified && (
                        <CircleCheck
                          className="w-3.5 h-3.5 text-[#2a5d42]"
                          aria-label="Email terverifikasi"
                        />
                      )}
                    </div>
                    <p className="text-sm font-semibold text-[#111111] truncate mt-0.5">{row.display}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => startEdit(row.key)}
                    aria-label={`Ubah ${row.label.toLowerCase()}`}
                    className="w-9 h-9 rounded-lg flex items-center justify-center text-[#525252] hover:bg-[#f2f2f2] hover:text-[#111111] shrink-0 cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </section>

            <button
              type="button"
              onClick={async () => {
                if (await logout()) onNavigate('/');
              }}
              className="w-full h-10 rounded-lg border border-[#e5c9c2] bg-white text-sm font-semibold text-[#9a3b26] hover:bg-[#fbf4f2] inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
              <span>Keluar</span>
            </button>
          </>
        )}
      </section>
    </main>
  );
}
