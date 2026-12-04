import 'dotenv/config';

import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { csrfGuard, getAllowedOrigins } from './middlewares/auth';
import { morganMiddleware } from './middlewares/morganMiddleware';
import { errorHandler } from './middlewares/errorHandler';
import { auditContextMiddleware } from './middlewares/auditContext';

import { authRouter } from './routes/auth.routes';
import { uploadRouter } from './routes/upload.routes';
import { logRouter } from './routes/log.routes';
import regionRouter from './routes/region.route';
import passwordResetRouter from './routes/password_reset.routes';
import userRouter from './routes/user.route';
import vtuRouter from './routes/vtu.routes';
import bankRouter from './routes/bank.route';
import pimCardRouter from './routes/pim_card.route';
import walletRouter from './routes/wallet.route';
import withdrawalRouter from './routes/withdrawal.route';
import paymentRouter from './routes/payment.route';
import notificationRouter from './routes/notification.route';
import pagaTestRouter from './routes/paga_test.routes';
import earningRouter from './routes/earning.route';
import kycRouter from './routes/kyc.route';
import patronRouter from './routes/patron.route';
import talkzoneRouter from './routes/talkzone.route';
import reelRouter from './routes/reel.route';
import gistsRouter from './routes/gists.route';
import webhookRouter from './routes/webhook.route';
import queueRouter from './routes/queue.route';
import publicNoticeRouter from './routes/public_notice.route';
import adminNoticeRouter from './routes/admin_notice.route';
import auctionRouter from './routes/auction.route';
import commissionLogRouter from './routes/commission_log.route';
import productRouter from './routes/product.route';
import categoryRouter from './routes/category.route';
import shopOrderRouter from './routes/order.route';
import reviewRouter from './routes/review.route';
import linkedAccountRouter from './routes/linked_account.route';
import coopRouter from './routes/coop.route';
import storeGuestRouter from './routes/store_guest.route';
import sellerRouter from './routes/seller.route';
import { Server as SocketIOServer } from 'socket.io';
import { setupSockets } from './sockets';

// Initialize background workers
import './queue';

// Initialize auction expiry sweep (isolated from the pre-existing, currently-unimported ./cron)
import './cron/auction.cron';
// Cooperative: payment reconciliation and lock maturity
import './cron/coop.cron';

const app = express();
const PORT = process.env.PORT || 3000;

// Trust the first hop (reverse proxy / PM2 / load balancer) so req.ip and
// req.secure reflect the real client via X-Forwarded-For instead of the
// proxy's own address. Without this, IP-based rate limiting collapses
// every client behind the proxy onto a single key.
app.set('trust proxy', 1);

// ─── Security Middlewares ─────────────────────────────────────────────────────
app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: false, // Disable CSP in dev for easier testing
}));

app.use(cors({
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
        const allowedLinks = getAllowedOrigins();

        // Allow internal requests or tools like Postman (where origin is undefined)
        if (!origin) return callback(null, true);

        if (allowedLinks.includes(origin) || allowedLinks.includes('*')) {
            callback(null, true);
        } else {
            // Log this so you can see it in 'pm2 logs'
            console.error(`[CORS REJECTED] Origin: ${origin} not in ${allowedLinks}`);
            // Use false instead of Error to prevent 500 status codes
            callback(null, false);
        }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
    credentials: true,
    optionsSuccessStatus: 200
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
// Cookie sessions: block cross-site state-changing requests (see middlewares/auth.ts).
app.use(csrfGuard);
app.use(auditContextMiddleware);

// ─── Logging ──────────────────────────────────────────────────────────────────
app.use(morganMiddleware);

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/api/health', (req: Request, res: Response) => {
    res.status(200).json({ status: 'success', message: 'Backend is running' });
});

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/auth', authRouter);
app.use('/api/uploads', uploadRouter);
app.use('/api/logs', logRouter);
app.use('/api/regions', regionRouter);
app.use('/api/password_reset', passwordResetRouter);
app.use('/api/users', userRouter);
app.use('/api/banks', bankRouter);
app.use('/api/vtu', vtuRouter);
app.use('/api/pim_cards', pimCardRouter);
app.use('/api/wallet', walletRouter);
app.use('/api/withdrawal', withdrawalRouter);
app.use('/api/payment', paymentRouter);
app.use('/api/notifications', notificationRouter);
app.use('/api/paga-test', pagaTestRouter);
app.use('/api/earnings', earningRouter);
app.use('/api/kyc', kycRouter);
app.use('/api/patrons', patronRouter);
app.use('/api/talkzone', talkzoneRouter);
app.use('/api/reels', reelRouter);
app.use('/api/gists', gistsRouter);
app.use('/api/webhooks', webhookRouter);
app.use('/api/queues', queueRouter);
app.use('/api/public-notices', publicNoticeRouter);
app.use('/api/admin-notices', adminNoticeRouter);
app.use('/api/auctions', auctionRouter);
app.use('/api/commission-logs', commissionLogRouter);
app.use('/api/products', productRouter);
app.use('/api/categories', categoryRouter);
app.use('/api/orders', shopOrderRouter);
app.use('/api/reviews', reviewRouter);
app.use('/api/store-guest', storeGuestRouter);
app.use('/api/seller', sellerRouter);
app.use('/api/linked-accounts', linkedAccountRouter);
app.use('/api/coop', coopRouter);
app.get('/api/test', (req: Request, res: Response) => {
    const encryptedText = encryptText('Hello World');
    const decryptedText = decryptEncryptedText(encryptedText);
    res.status(200).json({ status: 'success', message: 'Backend is running', encryptedText, decryptedText });
});

app.all(/.*/, (req: Request, res: Response, next: NextFunction) => {
    res.status(404).json({
        status: 'fail',
        message: `Can't find ${req.originalUrl} on this server!`,
        data: null,
    });
});

app.use(errorHandler);

import { referralWorker } from './queue/workers/referral.worker';
import { referralQueue } from './queue/referral.queue';
import { smsWorker } from './queue/workers/sms.worker';
import { smsQueue } from './queue/sms.queue';
import { mailWorker } from './queue/workers/mail.worker';
import { mailQueue } from './queue/mail.queue';
import { decryptEncryptedText, encryptText } from './utils/crypto';

const server = app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});

const io = new SocketIOServer(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        credentials: true
    }
});

setupSockets(io);

let isShuttingDown = false;

// Graceful Shutdown
async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log("Shutting down gracefully...");
    try {
        await referralWorker.close(); // Finish active jobs, stop accepting new ones
        await referralQueue.close();  // Close the queue connection
        await smsWorker.close();
        await smsQueue.close();
        await mailWorker.close();
        await mailQueue.close();
        console.log("Closed background workers and queues.");
    } catch (err) {
        console.error("Error during graceful shutdown:", err);
    }

    server.close(() => {
        console.log("HTTP server closed.");
        process.exit(0);
    });

    // Fallback: forcefully exit if connections hang the server.close()
    setTimeout(() => {
        console.error("Could not close connections in time, forcefully shutting down");
        process.exit(1);
    }, 5000);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
