// Server env guard: fail loudly with a clear message instead of
// passing undefined into Supabase clients (silent auth failures).
export function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}
