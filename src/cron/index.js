const cron = require('node-cron');
const subscriptionService = require('../services/subscriptionService');

/**
 * Starts the automated subscription expiry cron job.
 * Runs daily at 9:00 AM IST to send the 3-day pre-expiry reminder and
 * post-expiry notification, and transition expired subscriptions to 'EXPIRED' status.
 */
const startSubscriptionCron = () => {
    // Daily morning run at 9:00 AM IST for 3-day pre-expiry and post-expiry notifications
    cron.schedule('0 9 * * *', async () => {
        try {
            console.log('[Subscription Cron] Running daily 9:00 AM IST subscription expiry checks...');
            const report = await subscriptionService.checkAndSendReminders();
            console.log('[Subscription Cron] Check finished:', JSON.stringify(report));
        } catch (err) {
            console.error('[Subscription Cron] Error during 9:00 AM IST check:', err.message);
        }
    }, { timezone: 'Asia/Kolkata' });

    console.log('[Subscription Cron] Scheduled: Daily at 9:00 AM IST.');
};

module.exports = { startSubscriptionCron };
