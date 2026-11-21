import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { supabase } from '../lib/supabaseClient';
import VizoLogo from './VizoLogo';

export default function AuthScreen({ onAuthenticated }) {
  const [mode, setMode] = useState('login'); // 'login' | 'register'
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [infoMsg, setInfoMsg] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setErrorMsg('');
    setInfoMsg('');

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !password) {
      setErrorMsg('Escribe tu correo y contraseña.');
      return;
    }
    if (password.length < 6) {
      setErrorMsg('Usa al menos 6 caracteres en tu contraseña.');
      return;
    }

    setLoading(true);
    try {
      if (mode === 'login') {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password,
        });

        if (error) throw error;
        if (data?.user) {
          onAuthenticated(data.user);
        }
      } else {
        const { data, error } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
        });

        if (error) throw error;

        if (data?.session?.user) {
          onAuthenticated(data.session.user);
        } else {
          setInfoMsg('Cuenta creada. Ya puedes iniciar sesión.');
          setMode('login');
        }
      }
    } catch (err) {
      const msg = err?.message || '';
      if (msg.includes('Invalid login credentials')) {
        setErrorMsg('Correo o contraseña incorrectos.');
      } else {
        setErrorMsg(msg || 'No se pudo autenticar con Supabase.');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col justify-center min-h-[100dvh] bg-[#050505] text-white px-5 py-6 pt-safe pb-safe">
      <div className="w-full max-w-sm mx-auto space-y-6">
        <div className="flex flex-col items-center text-center space-y-2.5">
          <div className="relative flex items-center justify-center">
            <VizoLogo
              variant="full"
              className="relative w-56 sm:w-72 max-w-[74vw] mx-auto h-auto object-contain"
            />
          </div>
          <p className="text-xs sm:text-sm text-[#8E8E93]">
            {mode === 'login'
              ? 'Tu negocio e inventario en un solo lugar'
              : 'Crea tu cuenta en segundos'}
          </p>
        </div>

        <div className="bg-[#111114] border border-white/10 rounded-3xl p-5 sm:p-6 space-y-3.5 shadow-2xl">
          <form onSubmit={handleSubmit} className="space-y-3">
            <div>
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Correo electrónico"
                className="w-full min-h-[48px] px-4 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.08] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:border-[#10B981]/60 focus:ring-2 focus:ring-[#10B981]/25 transition"
              />
            </div>

            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete={
                  mode === 'login' ? 'current-password' : 'new-password'
                }
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Contraseña"
                className="w-full min-h-[48px] pl-4 pr-12 py-3 rounded-2xl bg-[#1A1A1E] border border-white/[0.08] text-sm text-white placeholder:text-[#8E8E93] focus:outline-none focus:border-[#10B981]/60 focus:ring-2 focus:ring-[#10B981]/25 transition"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label="Mostrar u ocultar contraseña"
                className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 rounded-xl flex items-center justify-center text-[#8E8E93] hover:text-white transition"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>

            {errorMsg && (
              <p className="text-xs text-red-400 text-center px-2 pt-0.5">
                {errorMsg}
              </p>
            )}

            {infoMsg && (
              <p className="text-xs text-[#13C27B] text-center px-2 pt-0.5">
                {infoMsg}
              </p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full min-h-[48px] py-3 rounded-2xl bg-[#10B981] hover:bg-[#13C27B] active:scale-[0.98] text-black font-semibold text-sm shadow-[0_6px_20px_rgba(16,185,129,0.25)] transition disabled:opacity-50"
            >
              {loading
                ? 'Entrando...'
                : mode === 'login'
                ? 'Entrar'
                : 'Crear cuenta'}
            </button>
          </form>
        </div>

        <div className="text-center">
          <button
            type="button"
            onClick={() => {
              setMode(mode === 'login' ? 'register' : 'login');
              setErrorMsg('');
              setInfoMsg('');
            }}
            className="min-h-[44px] px-4 text-xs text-[#8E8E93] hover:text-white transition"
          >
            {mode === 'login' ? (
              <>
                ¿Primera vez en VIZO?{' '}
                <span className="text-white font-medium">Crear cuenta</span>
              </>
            ) : (
              <>
                ¿Ya tienes cuenta?{' '}
                <span className="text-white font-medium">Entrar</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
