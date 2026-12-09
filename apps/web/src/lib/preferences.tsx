import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export const themes = ['system', 'light', 'dark'] as const;
type Theme = (typeof themes)[number];
type Density = 'comfortable' | 'compact';

function usePreference<T extends string>(name: string, values: readonly T[], initial: T) {
  const [value, setValue] = useState(() => {
    const stored = localStorage.getItem('flarehub.' + name);
    return values.find((option) => option === stored) ?? initial;
  });

  useEffect(() => {
    localStorage.setItem('flarehub.' + name, value);
  }, [name, value]);

  return [value, setValue] as const;
}

const ThemeContext = createContext({ theme: 'system' as Theme, setTheme: (_theme: Theme) => {} });
const DensityContext = createContext({
  density: 'comfortable' as Density,
  setDensity: (_density: Density) => {},
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = usePreference('theme', themes, 'system');

  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    function apply() {
      document.documentElement.dataset.mode = theme === 'system'
        ? (media.matches ? 'dark' : 'light')
        : theme;
    }
    apply();
    if (theme !== 'system') return;
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);

  return <ThemeContext.Provider value={{ theme, setTheme }}>{children}</ThemeContext.Provider>;
}

export function DensityProvider({ children }: { children: ReactNode }) {
  const [density, setDensity] = usePreference<Density>(
    'density', ['comfortable', 'compact'], 'comfortable',
  );
  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  return <DensityContext.Provider value={{ density, setDensity }}>{children}</DensityContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);
export const useDensity = () => useContext(DensityContext);
