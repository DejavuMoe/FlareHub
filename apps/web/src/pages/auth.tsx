import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { FingerprintIcon, SignInIcon } from '@phosphor-icons/react';
import {
  browserSupportsWebAuthn, startAuthentication, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { BootstrapRequestSchema, LoginSchema, type SsoErrorCode } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Navigate, useRouter, useSearch } from '@tanstack/react-router';
import { safeReturnPath } from '../lib/user-storage';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { BrandWordmark, PoweredByFooter } from '../components/brand-logo';
import { ErrorNotice, Loading, TotpInput } from '../components/ui';
import { api, authQuery, queryClient } from '../lib/api';
import { useFormCheck } from '../lib/form-check';

export function useAuth() {
  return useQuery(authQuery);
}

export function usePrincipal() {
  const user = useAuth().data?.user;
  if (!user) throw new Error('The app shell requires a signed-in user');
  return user;
}

export function LanguageButton() {
  const { t, i18n } = useTranslation();
  return <Button
    variant="ghost"
    title={t('language')}
    onClick={() => void i18n.changeLanguage(i18n.resolvedLanguage === 'zh-CN' ? 'en' : 'zh-CN')}
  >{i18n.resolvedLanguage === 'zh-CN' ? 'EN' : '简中'}</Button>;
}

/** Goes back to a page of the app by its full path, in place of the sign-in page in the history. */
function ReturnTo({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => { router.history.replace(href); }, [router, href]);
  return null;
}

export function AuthPage({ setup = false }: { setup?: boolean }) {
  const { t } = useTranslation();
  const status = useAuth();
  const { next, ssoError: redirectedSsoError } = useSearch({ strict: false }) as { next?: string; ssoError?: SsoErrorCode };
  const refreshStatus = () => queryClient.invalidateQueries({ queryKey: authQuery.queryKey });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [code, setCode] = useState('');
  const passwordLogin = useMutation({
    mutationFn: (body: object) => api(setup ? '/auth/bootstrap' : '/auth/login', { method: 'POST', body }),
    onSuccess: refreshStatus,
  });
  const tokenRequired = Boolean(setup && status.data?.setupTokenRequired);
  const check = useFormCheck<z.ZodType<object, object>>(
    !setup ? LoginSchema : tokenRequired ? BootstrapRequestSchema.safeExtend({ setupToken: z.string().min(1).max(512) }) : BootstrapRequestSchema,
    !setup ? { email, password, totpCode: code.trim() ? code.trim() : undefined } : {
      email, password, displayName: displayName.trim() ? displayName : undefined, setupToken: tokenRequired ? setupToken : undefined,
    },
    passwordLogin.error,
    { fields: setup ? ['email', 'password', 'displayName', 'setupToken'] : ['email', 'password', 'totpCode'] },
  );
  const passkeyLogin = useMutation({
    mutationFn: async (email: string) => {
      const options = await api<PublicKeyCredentialRequestOptionsJSON>(
        '/auth/passkey/login/options', { method: 'POST', body: { email: email || undefined } },
      );
      const response = await startAuthentication({ optionsJSON: options })
        .catch(() => { throw new Error('passkeyFailed'); });
      await api('/auth/passkey/login/verify', { method: 'POST', body: { response } });
    },
    onSuccess: refreshStatus,
  });

  // Single sign-on: the provider's page replaces this one, so the button stays busy until the browser leaves.
  const sso = setup ? undefined : status.data?.sso;
  const ssoError = setup ? undefined : redirectedSsoError ?? status.data?.ssoError;
  const [redirecting, setRedirecting] = useState(false);
  const [ownerSignIn, setOwnerSignIn] = useState(false);
  useEffect(() => {
    // Coming back with the browser's Back button restores this page as it was left.
    const reset = (event: PageTransitionEvent) => { if (event.persisted) setRedirecting(false); };
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);
  function startSso() {
    setRedirecting(true);
    passwordLogin.reset();
    passkeyLogin.reset();
    const back = safeReturnPath(next);
    window.location.assign(`/api/auth/oidc/start${back ? `?next=${encodeURIComponent(back)}` : ''}`);
  }

  if (status.data?.needsBootstrap && !setup) return <Navigate to="/setup" replace />;
  if (status.data?.authenticated) {
    const back = safeReturnPath(next);
    return back ? <ReturnTo href={back} /> : <Navigate to="/" replace search={{}} />;
  }
  if (setup && status.data && !status.data.needsBootstrap) return <Navigate to="/login" replace />;

  const submit = check.submit((body) => {
    passkeyLogin.reset();
    passwordLogin.mutate(body);
  });

  const busy = passwordLogin.isPending || passkeyLogin.isPending || redirecting;
  // With SSO-only the password form is the Owner's way back in: shown on request.
  const localSignIn = setup || !sso?.ssoOnly || ownerSignIn;
  const supportsPasskeys = browserSupportsWebAuthn();
  return (
    <main className="relative grid min-h-dvh place-items-center bg-kumo-elevated px-5 py-20">
      <div className="absolute top-5 right-5"><LanguageButton /></div>
      <div className="panel w-full max-w-md p-7 sm:p-9">
        <BrandWordmark size={32} />
        <h1 className="mt-7 text-2xl font-semibold tracking-tight">{t(setup ? 'setup' : 'login')}</h1>
        <p className="mt-2 mb-6 text-sm text-kumo-subtle">{t(setup ? 'setupDescription' : 'loginDescription')}</p>
        {status.isPending ? <Loading /> : status.isError ? (
          <ErrorNotice error={status.error} retry={() => void status.refetch()} />
        ) : <div className="grid gap-4">
          {ssoError && <Banner role="alert" variant="error" size="sm" description={t(`sso_error_${ssoError}`)} />}
          {sso?.oidc && <Button
            type="button" variant={sso.ssoOnly ? 'primary' : undefined} className="justify-center" icon={SignInIcon}
            loading={redirecting} disabled={busy && !redirecting} onClick={startSso}
          >{t(redirecting ? 'sso_redirecting' : 'sso_signInWith', { name: sso.oidc.name })}</Button>}
          {sso?.access && <p className="text-xs text-kumo-subtle">{t('sso_accessHint')}</p>}
          {sso?.oidc && localSignIn && <div className="flex items-center gap-3 text-xs text-kumo-subtle before:flex-1 before:border-t before:border-kumo-line after:flex-1 after:border-t after:border-kumo-line">{t('or')}</div>}
          {!localSignIn && <Button type="button" variant="ghost" className="justify-center" aria-expanded={false} onClick={() => setOwnerSignIn(true)}>
            {t('sso_ownerRecovery')}
          </Button>}
          {sso?.ssoOnly && localSignIn && <p className="text-xs text-kumo-subtle">{t('sso_ownerRecoveryHint')}</p>}
          {localSignIn && <form className="grid gap-4" noValidate onSubmit={submit}>
            <Input label={t('email')} name="email" type="email" autoComplete="username" required value={email}
              onChange={(event) => setEmail(event.target.value)} {...check.field('email')} />
            {setup && <Input label={t('optionalDisplayName')} name="displayName" maxLength={80} autoComplete="name" value={displayName}
              onChange={(event) => setDisplayName(event.target.value)} {...check.field('displayName')} />}
            {tokenRequired && <Input
              label={t('setupToken')} name="setupToken" type="password" autoComplete="off" maxLength={512}
              description={t('setupTokenHint')} required value={setupToken}
              onChange={(event) => setSetupToken(event.target.value)} {...check.field('setupToken')}
            />}
            <Input
              label={t('password')}
              name="password"
              type="password"
              autoComplete={setup ? 'new-password' : 'current-password'}
              description={setup ? t('passwordHint') : undefined}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              {...check.field('password')}
            />
            {!setup && <TotpInput value={code} onChange={(event) => setCode(event.target.value)} {...check.field('totpCode')} />}
            <ErrorNotice error={passwordLogin.error ?? passkeyLogin.error} fields={check.shownAt} />
            <Button type="submit" variant="primary" className="justify-center" loading={passwordLogin.isPending} disabled={passkeyLogin.isPending}>
              {t(setup ? 'createOwner' : 'signIn')}
            </Button>
            {!setup && <>
              <div className="flex items-center gap-3 text-xs text-kumo-subtle before:flex-1 before:border-t before:border-kumo-line after:flex-1 after:border-t after:border-kumo-line">{t('or')}</div>
              <Button
                type="button"
                className="justify-center"
                icon={FingerprintIcon}
                loading={passkeyLogin.isPending}
                disabled={!supportsPasskeys || busy}
                title={!supportsPasskeys ? t('passkeyUnsupported') : undefined}
                onClick={() => {
                  passwordLogin.reset();
                  passkeyLogin.mutate(email.trim());
                }}
              >{t('usePasskey')}</Button>
            </>}
          </form>}
        </div>}
      </div>
      <PoweredByFooter className="absolute inset-x-0 bottom-0" />
    </main>
  );
}
