import cron from 'node-cron';
import { logger } from '../utils/logger';
import { CoopService } from '../services/coop.service';

// PM2 gives every process an incremental index string ('0', '1', etc.) via NODE_APP_INSTANCE
const isPrimaryCluster = !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0';

let isCoopReconcileRunning = false;

if (isPrimaryCluster) {
    logger.info('[coop-cron] Primary cluster instance detected. Registering cooperative payment reconciliation and lock maturity.');

    // Settles cooperative Paga payments whose webhook never arrived, and matures locks whose period has ended.
    cron.schedule('*/5 * * * *', async () => {
        if (isCoopReconcileRunning) {
            logger.warn('[coop-cron] Previous run is still going. Skipping this tick.');
            return;
        }

        isCoopReconcileRunning = true;
        try {
            await CoopService.reconcilePending();
            await CoopService.matureDueLocks();
            await CoopService.confirmPendingLoanWithdrawals();
            await CoopService.applyLateFees();
        } catch (err: any) {
            logger.error(`[coop-cron] Unhandled error: ${err.message}`);
        } finally {
            isCoopReconcileRunning = false;
        }
    });
} else {
    logger.info(`[coop-cron] Secondary cluster worker index (${process.env.NODE_APP_INSTANCE}) isolated: skipping scheduler binding.`);
}
