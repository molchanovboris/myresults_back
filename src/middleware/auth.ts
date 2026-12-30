import { NextFunction, Request, Response } from 'express';

import { isEmailAllowed } from '../lib/config';
import { verifyToken, type JwtPayload } from '../lib/jwt';
import { prisma } from '../lib/prisma';

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  let payload: JwtPayload;
  try {
    payload = verifyToken(token);
  } catch {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: payload.userId } });

    if (!user || !isEmailAllowed(user.email)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    req.user = user;
    next();
  } catch (err) {
    // A database failure must not look like an invalid token: the app drops its saved session on 401.
    next(err);
  }
}
