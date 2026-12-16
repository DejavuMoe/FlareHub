import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { FingerprintIcon } from '@phosphor-icons/react';
import {
  browserSupportsWebAuthn, startAuthentication, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Navigate, useRouter, useSearch } from '@tanstack/react-router';
import { safeReturnPath } from '../lib/user-storage';
import { useEffect, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { BrandWordmark, PoweredByFooter } from '../components/brand-logo';
import { ErrorNotice, Loading, TotpInput, formText } from '../components/ui';
import { api, authQuery, queryClient } from '../lib/api';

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
  const { next } = useSearch({ strict: false }) as { next?: string };
  const refreshStatus = () => queryClient.invalidateQueries({ queryKey: authQuery.queryKey });
  const passwordLogin = useMutation({
    mutationFn: async (form: FormData) => {
      const email = formText(form, 'email').trim();
      const password = formText(form, 'password');
      if (setup) {
        await api('/auth/bootstrap', { method: 'POST', body: {
          email, password, displayName: formText(form, 'displayName').trim() || undefined,
          setupToken: formText(form, 'setupToken') || undefined,
        } });
      } else {
        await api('/auth/login', { method: 'POST', body: {
          email, password, totpCode: formText(form, 'code') || undefined,
        } });
      }
    },
    onSuccess: refreshStatus,
  });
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

  if (status.data?.needsBootstrap && !setup) return <Navigate to="/setup" replace />;
  if (status.data?.authenticated) {
    const back = safeReturnPath(next);
    return back ? <ReturnTo href={back} /> : <Navigate to="/" replace search={{}} />;
  }
  if (setup && status.data && !status.data.needsBootstrap) return <Navigate to="/login" replace />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    passkeyLogin.reset();
    passwordLogin.mutate(new FormData(event.currentTarget));
  }

  const busy = passwordLogin.isPending || passkeyLogin.isPending;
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
        ) : <form className="grid gap-4" onSubmit={submit}>
          <Input label={t('email')} name="email" type="email" autoComplete="username" required />
          {setup && <Input label={t('optionalDisplayName')} name="displayName" maxLength={80} autoComplete="name" />}
          {setup && status.data?.setupTokenRequired && <Input
            label={t('setupToken')} name="setupToken" type="password" autoComplete="off" maxLength={512}
            description={t('setupTokenHint')} required
          />}
          <Input
            label={t('password')}
            name="password"
            type="password"
            autoComplete={setup ? 'new-password' : 'current-password'}
            minLength={setup ? 10 : undefined}
            description={setup ? t('passwordHint') : undefined}
            required
          />
          {!setup && <TotpInput />}
          <ErrorNotice error={passwordLogin.error ?? passkeyLogin.error} />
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
              onClick={(event) => {
                passwordLogin.reset();
                const form = event.currentTarget.form;
                passkeyLogin.mutate(form ? formText(new FormData(form), 'email').trim() : '');
              }}
            >{t('usePasskey')}</Button>
          </>}
        </form>}
      </div>
      <PoweredByFooter className="absolute inset-x-0 bottom-0" />
    </main>
  );
}
