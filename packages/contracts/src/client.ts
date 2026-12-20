import type { paths } from './generated/api'

export type LoginRequest = paths['/api/v1/auth/login']['post']['requestBody']['content']['application/json']
export type LoginResponse = paths['/api/v1/auth/login']['post']['responses']['200']['content']['application/json']

export async function login(baseUrl: string, credentials: LoginRequest): Promise<LoginResponse> {
  const response = await fetch(new URL('/api/v1/auth/login', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
    credentials: 'include'
  })
  if (!response.ok) throw new Error(`OpenKeep login failed with HTTP ${response.status}`)
  return response.json() as Promise<LoginResponse>
}
