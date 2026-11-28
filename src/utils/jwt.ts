import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';

export const signAccessToken = (id: string) => {
    // Short-lived: the web app renews it silently with the refresh cookie, so a leaked access token is
    // only useful for a few minutes.
    return jwt.sign({ id, jti: randomUUID() }, process.env.JWT_SECRET || 'secret', {
        expiresIn: '15m',
    });
};

export const signRefreshToken = (id: string) => {
    // jti makes every refresh token unique, so rotation always invalidates the previous one.
    return jwt.sign({ id, jti: randomUUID() }, process.env.JWT_REFRESH_SECRET || 'refresh_secret', {
        expiresIn: '7d',
    });
};
