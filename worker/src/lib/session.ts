/** 登录成功后签发会话 JWT 的统一入口，密码登录与两步验证共用。 */
import type { Env } from '../env';
import { jwtSecret } from './auth';
import { signJWT } from './crypto';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: string;
  token_version: number;
}

export async function issueSession(env: Env, user: SessionUser) {
  const hours = parseFloat(env.JWT_EXPIRES_HOURS || '168') || 168;
  const token = await signJWT({ sub: user.id, email: user.email, role: user.role, tv: user.token_version }, jwtSecret(env), hours);
  return {
    token,
    expiresIn: hours * 3600,
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
  };
}
