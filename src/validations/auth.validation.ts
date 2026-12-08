import { z } from 'zod';

export const registerSchema = z.object({
    body: z.object({
        name: z.string({ error: 'name is required' }).min(2, 'name must be at least 2 characters long').max(255, 'name must be at most 255 characters long'),
        username: z.string({ error: 'username is required' }).min(2, 'username must be at least 2 characters long').max(50, 'username must be at most 50 characters long').regex(/^\s*[a-zA-Z0-9_-]+\s*$/, 'username can only contain letters, numbers, - and _ (no spaces)'),
        email: z.string({ error: 'email is required' }).email('Please provide a valid email address').max(255, 'email must be at most 255 characters long'),
        phone: z.string({ error: 'phone is required' }).min(10, 'phone number must be at least 10 digits long').max(15, 'phone number must be at most 15 digits long'),
        region_id: z.string({ error: 'region is required' }).regex(/^\d+$/, 'Please select a valid region'),
        country: z.string({ error: 'country is required' }).min(1, 'country is required'),
        // Optional: no longer asked at signup (client, 2026-12-08); partners pick it later from the dashboard.
        state_id: z.string().regex(/^\d+$/, 'invalid state').nullish(),
        // Not asked at signup any more; partners add it later from the dashboard popup or profile.
        // Still accepted (and validated) if a client sends it.
        next_of_kin_name: z.string().trim().min(2, 'next of kin name is too short').max(255, 'next of kin name is too long').nullish(),
        next_of_kin_phone: z.string().trim().min(10, 'next of kin phone must be at least 10 digits long').max(15, 'next of kin phone must be at most 15 digits long').nullish(),
        password: z.string({ error: 'password is required' }).min(8, 'password must be at least 8 characters long').max(255, 'password must be at most 255 characters long'),
        // confirm_password: z.string({ error: 'confirm password is required' }).min(8, 'confirm password must be at least 8 characters long').max(255, 'confirm password must be at most 255 characters long'),
        referral_id: z.string({ error: 'referral id is required' }).min(1, 'referral id is required'),
        activation_code: z.string({ error: 'activation code is required' }).nullish(),
        picture_url: z.string().url().nullish()
    })
    // .refine((data) => data.password === data.confirm_password, {
    //     message: 'Passwords do not match',
    //     path: ['confirm_password'],
    // }),
});

export const registerPatronSchema = z.object({
    body: z.object({
        name: z.string({ error: 'name is required' }).min(2, 'name must be at least 2 characters long').max(255, 'name must be at most 255 characters long'),
        email: z.string({ error: 'email is required' }).email('Please provide a valid email address').max(255, 'email must be at most 255 characters long'),
        phone: z.string({ error: 'phone is required' }).min(10, 'phone number must be at least 10 digits long').max(15, 'phone number must be at most 15 digits long'),
        password: z.string({ error: 'password is required' }).min(8, 'password must be at least 8 characters long').max(255, 'password must be at most 255 characters long'),
        patronType: z.enum(['individual', 'group'], { error: 'patronType must be individual or group' }),
        planId: z.string({ error: 'planId must be a string' }).min(1, 'Please select a plan'),
    }),
});
export const registerStoreGuestSchema = z.object({
    body: z.object({
        name: z.string({ error: 'name is required' }).min(2, 'name must be at least 2 characters long').max(255, 'name must be at most 255 characters long'),
        email: z.string({ error: 'email is required' }).email('Please provide a valid email address').max(255, 'email must be at most 255 characters long'),
        phone: z.string({ error: 'phone is required' }).min(10, 'phone number must be at least 10 digits long').max(15, 'phone number must be at most 15 digits long'),
        password: z.string({ error: 'password is required' }).min(8, 'password must be at least 8 characters long').max(255, 'password must be at most 255 characters long'),
        inviteCode: z.string({ error: 'invite code is required' }).min(1, 'invite code is required'),
    }),
});

export const loginSchema = z.object({
    body: z.object({
        emailOrUsername: z.string({ error: 'Email or username is required' }).min(1, 'Email or username is required'),
        password: z.string({ error: 'Password is required' }).min(1, 'Password is required'),
    }),
});

export const refreshTokenSchema = z.object({
    body: z.object({
        // Optional: the web app sends it as an httpOnly cookie instead (see getNewToken).
        refreshToken: z.string().min(1).optional(),
    }).optional(),
});
