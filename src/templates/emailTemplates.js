/**
 * Production-Grade HTML Email Templates for InPinch Platform.
 * Feature-responsive layout, inline CSS styling, dark-navy branding, and clear CTA typography.
 */

const baseContainer = (title, headerColor, contentHtml) => `
<div style="font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #FAF9F6; padding: 40px 15px; color: #0A1428; margin: 0;">
  <div style="max-width: 580px; margin: 0 auto; background-color: #FFFFFF; border-radius: 16px; border: 1px solid #E0D5C3; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06);">
    <!-- Header -->
    <div style="background-color: #0A1428; padding: 28px 32px; text-align: center;">
      <h1 style="color: #C5A880; font-size: 24px; font-weight: 700; margin: 0; letter-spacing: 3px;">INPINCH</h1>
      <p style="color: #8AA0B8; font-size: 11px; margin: 6px 0 0; letter-spacing: 1.5px; text-transform: uppercase;">Local Marketplace Platform</p>
    </div>
    
    <!-- Body Content -->
    <div style="padding: 36px 32px;">
      <h2 style="color: ${headerColor}; font-size: 20px; font-weight: 600; margin: 0 0 16px;">${title}</h2>
      ${contentHtml}
      <hr style="border: none; border-top: 1px solid #F0E8DD; margin: 28px 0;" />
      <p style="font-size: 12px; color: #8AA0B8; text-align: center; margin: 0; line-height: 1.5;">
        This is an automated notification from InPinch Platform.<br />
        If you have questions, contact <a href="mailto:support@inpinch.com" style="color: #C5A880; text-decoration: none;">support@inpinch.com</a>
      </p>
    </div>
  </div>
</div>
`;

/**
 * 1. OTP Security Template
 */
function otpTemplate({ name, otp, ttlMinutes = 10 }) {
  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Hello <strong>${name || 'Valued User'}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Your One-Time Password (OTP) for account authentication is:</p>
    <div style="background-color: #FAF9F6; border: 2px dashed #C5A880; border-radius: 12px; padding: 20px; text-align: center; margin: 24px 0;">
      <span style="font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #0A1428;">${otp}</span>
    </div>
    <p style="font-size: 13px; color: #666;">This OTP is valid for <strong>${ttlMinutes} minutes</strong>. Do not share this code with anyone.</p>
  `;
  return baseContainer('🔐 Account Verification Code', '#0A1428', content);
}

/**
 * 2. Welcome Email Template
 */
function welcomeTemplate({ vendor_name, store_name }) {
  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Dear <strong>${vendor_name}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Welcome to InPinch! Your store <strong>${store_name}</strong> has been successfully registered on our neighborhood marketplace platform.</p>
    <div style="background-color: #FAF9F6; border-radius: 10px; border: 1px solid #E0D5C3; padding: 20px; margin: 20px 0;">
      <h3 style="margin: 0 0 10px; font-size: 14px; color: #0A1428;">Next Steps:</h3>
      <ul style="margin: 0; padding-left: 20px; font-size: 13px; color: #555; line-height: 1.7;">
        <li>Set up your business operating hours and store logo</li>
        <li>Add products and catalog pricing</li>
        <li>Receive customer orders directly from residents in your society</li>
      </ul>
    </div>
    <div style="text-align: center; margin: 28px 0;">
      <a href="http://localhost:3000" style="background-color: #0A1428; color: #C5A880; font-weight: bold; padding: 14px 32px; border-radius: 10px; text-decoration: none; font-size: 14px; display: inline-block;">OPEN VENDOR DASHBOARD</a>
    </div>
  `;
  return baseContainer('🎉 Welcome to InPinch Marketplace!', '#0A1428', content);
}

/**
 * 3. Subscription Expiry Warning & Post-Expiry Notification Template
 */
function subscriptionExpiryTemplate({ vendor_name, store_name, plan_name, plan_price, status, end_date, daysLeft }) {
  const isExpired = daysLeft < 0 || String(status || '').toUpperCase() === 'EXPIRED';
  const effectiveStatus = isExpired ? 'EXPIRED' : 'ACTIVE';
  const isToday = !isExpired && daysLeft === 0;
  const headerColor = isExpired ? '#B91C1C' : (daysLeft <= 1 ? '#DC2626' : '#B78103');
  const statusColor = isExpired ? '#B91C1C' : '#166534';
  const displayPlanName = plan_name || 'Monthly Merchant Subscription';
  const displayPrice = plan_price ? `₹${parseFloat(plan_price).toFixed(0)} / month` : 'Monthly Plan';
  const portalBaseUrl = (process.env.FRONTEND_URL || process.env.VENDOR_PORTAL_URL || 'https://inpinch.com').replace(/\/+$/, '');

  let milestoneMessage = '';
  let badgeTitle = '';

  if (isExpired) {
    badgeTitle = '⚠️ Subscription Expired';
    milestoneMessage = `Your InPinch subscription (<strong>${displayPlanName}</strong>) for <strong>${store_name}</strong> expired on <strong>${end_date || 'N/A'}</strong> and its status is now <span style="color: #B91C1C; font-weight: bold;">EXPIRED</span>. Please renew or reactivate your subscription to continue receiving orders and using subscription-dependent features.`;
  } else if (isToday) {
    badgeTitle = '🚨 Subscription Expires Today!';
    milestoneMessage = `Your InPinch subscription (<strong>${displayPlanName}</strong>) for <strong>${store_name}</strong> <span style="color: #DC2626; font-weight: bold;">expires TODAY</span> (${end_date || 'N/A'}). Please renew immediately to keep your store active without interruption.`;
  } else if (daysLeft === 1) {
    badgeTitle = '🔔 Subscription Expiring Tomorrow';
    milestoneMessage = `Your InPinch subscription (<strong>${displayPlanName}</strong>) for <strong>${store_name}</strong> will expire in <strong style="color: #DC2626;">1 day</strong> (tomorrow) on <strong>${end_date}</strong>.`;
  } else {
    badgeTitle = `🔔 Subscription Expiring in ${daysLeft} Days`;
    milestoneMessage = `Your InPinch subscription (<strong>${displayPlanName}</strong>) for <strong>${store_name}</strong> is expiring in <strong style="color: #B78103;">${daysLeft} days</strong> on <strong>${end_date}</strong>. Please renew before expiry to continue uninterrupted service.`;
  }

  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Dear <strong>${vendor_name}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">
      ${milestoneMessage}
    </p>
    <div style="background-color: #FAF9F6; border-radius: 10px; border: 1px solid #E0D5C3; padding: 16px 20px; margin: 20px 0; font-size: 13px;">
      <table width="100%" cellpadding="6" style="border-collapse: collapse;">
        <tr><td style="color: #787F8C;">Store Name:</td><td style="font-weight: bold;">${store_name}</td></tr>
        <tr><td style="color: #787F8C;">Plan:</td><td style="font-weight: bold;">${displayPlanName}</td></tr>
        <tr><td style="color: #787F8C;">Status:</td><td style="font-weight: bold; color: ${statusColor};">${effectiveStatus}</td></tr>
        <tr><td style="color: #787F8C;">Expiry Date:</td><td style="font-weight: bold; color: ${headerColor};">${end_date || 'N/A'}</td></tr>
        <tr><td style="color: #787F8C;">Billing:</td><td style="font-weight: bold; color: #166534;">${displayPrice}</td></tr>
      </table>
    </div>
    <p style="font-size: 13px; color: #666; line-height: 1.5;">
      💡 <em>Tip: You can apply any active vendor discount coupon in your vendor panel before paying online to get an instant discount!</em>
    </p>
    <div style="text-align: center; margin: 28px 0;">
      <a href="${portalBaseUrl}/subscription-plans" style="background-color: #0A1428; color: #C5A880; font-weight: bold; padding: 14px 32px; border-radius: 10px; text-decoration: none; font-size: 14px; display: inline-block;">RENEW SUBSCRIPTION NOW</a>
    </div>
  `;
  return baseContainer(badgeTitle, headerColor, content);
}

/**
 * 4. Subscription Renewal Success Template
 */
function renewalSuccessTemplate({ vendor_name, store_name, end_date, amount = 499.00, transaction_id }) {
  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Dear <strong>${vendor_name}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Your subscription for <strong>${store_name}</strong> has been successfully renewed! Your shop is live and visible to all local resident customers on the InPinch user portal.</p>
    <div style="background-color: #FAF9F6; border-radius: 10px; border: 1px solid #E0D5C3; padding: 18px 20px; margin: 20px 0; font-size: 13px;">
      <table width="100%" cellpadding="6" style="border-collapse: collapse;">
        <tr><td style="color: #787F8C;">Store Name:</td><td style="font-weight: bold;">${store_name}</td></tr>
        <tr><td style="color: #787F8C;">Plan:</td><td style="font-weight: bold;">Monthly Merchant Subscription</td></tr>
        <tr><td style="color: #787F8C;">Active Until:</td><td style="font-weight: bold; color: #166534;">${end_date}</td></tr>
        <tr><td style="color: #787F8C;">Amount Paid:</td><td style="font-weight: bold;">₹${parseFloat(amount ?? 499).toFixed(2)}</td></tr>
        <tr><td style="color: #787F8C;">Payment Method:</td><td style="font-weight: bold;">Online Payment</td></tr>
        <tr><td style="color: #787F8C;">Transaction Reference:</td><td style="font-family: monospace; font-size: 12px;">${transaction_id}</td></tr>
      </table>
    </div>
  `;
  return baseContainer('✅ Subscription Renewed Successfully', '#166534', content);
}

/**
 * 5. Customer Order Invoice Template
 */
function invoiceTemplate({ customer_name, order_id, total_amount, items = [], store_name }) {
  const itemRows = items.map(item => `
    <tr>
      <td style="padding: 8px 0; font-size: 13px; color: #333;">${item.item_name} (x${item.quantity})</td>
      <td style="padding: 8px 0; font-size: 13px; color: #333; text-align: right;">₹${(item.unit_price * item.quantity).toFixed(2)}</td>
    </tr>
  `).join('');

  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Dear <strong>${customer_name}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Thank you for your order at <strong>${store_name}</strong>. Here is your order receipt:</p>
    <div style="background-color: #FAF9F6; border-radius: 10px; border: 1px solid #E0D5C3; padding: 20px; margin: 20px 0;">
      <h4 style="margin: 0 0 12px; font-size: 14px; color: #0A1428;">Order #${order_id} Receipt</h4>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse;">
        ${itemRows}
        <tr><td colspan="2" style="border-top: 1px solid #E0D5C3; padding-top: 10px;"></td></tr>
        <tr>
          <td style="font-size: 14px; font-weight: bold; color: #0A1428;">Total Paid:</td>
          <td style="font-size: 14px; font-weight: bold; color: #166534; text-align: right;">₹${total_amount.toFixed(2)}</td>
        </tr>
      </table>
    </div>
  `;
  return baseContainer(`🧾 Order Receipt #${order_id}`, '#0A1428', content);
}

/**
 * 6. Password Reset Success Template
 */
function passwordResetSuccessTemplate({ name }) {
  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Hello <strong>${name || 'Valued User'}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Your password for InPinch account has been changed successfully.</p>
    <p style="font-size: 13px; color: #888;">If you did not perform this password reset, please contact security support immediately.</p>
  `;
  return baseContainer('🔒 Password Changed Successfully', '#0A1428', content);
}

/**
 * 7. Account Email Verification Template
 */
function verificationTemplate({ name, verificationUrl }) {
  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Hello <strong>${name}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">Please click the button below to verify your email address and activate your account:</p>
    <div style="text-align: center; margin: 28px 0;">
      <a href="${verificationUrl}" style="background-color: #0A1428; color: #C5A880; font-weight: bold; padding: 14px 32px; border-radius: 10px; text-decoration: none; font-size: 14px; display: inline-block;">VERIFY EMAIL ADDRESS</a>
    </div>
  `;
  return baseContainer('✉️ Verify Your Email Address', '#0A1428', content);
}

/**
 * 8. Login Security Alert Template
 */
function loginAlertTemplate({ name, role = 'user', store_name = null, loginMethod = 'Password', loginTime = null, ipAddress = null, userAgent = null }) {
  const isVendor = role === 'vendor';
  const roleTitle = isVendor ? `Merchant Partner (${store_name || 'Vendor'})` : 'Resident User';
  const portalName = isVendor ? 'InPinch Vendor Merchant Portal / App' : 'InPinch Resident Website / App';

  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #333;">Hello <strong>${name || (isVendor ? store_name : 'Valued Resident')}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">
      A successful login to your <strong>${portalName}</strong> account was detected.
    </p>

    <div style="background-color: #FAF9F6; border: 1px solid #E0D5C3; border-radius: 12px; padding: 20px; margin: 22px 0;">
      <h3 style="margin: 0 0 14px; font-size: 14px; color: #0A1428; text-transform: uppercase; letter-spacing: 1px;">🔐 Session Details</h3>
      <table style="width: 100%; font-size: 13px; color: #4A5568; line-height: 1.8; border-collapse: collapse;">
        <tr>
          <td style="width: 35%; font-weight: 600; color: #2D3748;">Account Type:</td>
          <td>${roleTitle}</td>
        </tr>
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Authentication Method:</td>
          <td><span style="background-color: #E2E8F0; padding: 2px 8px; border-radius: 4px; font-weight: 600; font-size: 12px;">${loginMethod}</span></td>
        </tr>
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Login Time:</td>
          <td>${loginTime || new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST'}</td>
        </tr>
        ${ipAddress && ipAddress !== '127.0.0.1' && ipAddress !== '::1' ? `
        <tr>
          <td style="font-weight: 600; color: #2D3748;">IP Address:</td>
          <td><code>${ipAddress}</code></td>
        </tr>` : ''}
        ${userAgent ? `
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Device / Browser:</td>
          <td style="word-break: break-word; font-size: 12px; color: #718096;">${userAgent.substring(0, 100)}</td>
        </tr>` : ''}
      </table>
    </div>

    <div style="background-color: #FFF8E6; border-left: 4px solid #D69E2E; padding: 14px 18px; border-radius: 6px; margin: 20px 0; font-size: 13px; color: #744210; line-height: 1.6;">
      <strong>Security Notice:</strong> If this login was authorized by you, no action is required. If you did not perform this login, please immediately change your password or reach out to our security team.
    </div>

    <div style="text-align: center; margin: 28px 0 10px;">
      <a href="mailto:support@inpinch.com?subject=Unauthorized%20Login%20Alert" style="background-color: #0A1428; color: #C5A880; font-weight: 700; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-size: 13px; display: inline-block;">REPORT SUSPICIOUS ACTIVITY</a>
    </div>
  `;

  return baseContainer('🔐 Security Alert: Successful Login Detected', '#0A1428', content);
}


/**
 * 9. Service Enquiry Alert Template
 */
function serviceEnquiryTemplate({
  merchant_name,
  store_name,
  enquiry_id,
  customer_name,
  customer_phone,
  service_type,
  preferred_time,
  description,
  society_name,
  sector,
  created_at
}) {
  const cleanPhone = (customer_phone || '').replace(/[^0-9]/g, '');
  const telLink = cleanPhone ? `tel:${cleanPhone}` : null;
  const whatsappLink = cleanPhone ? `https://wa.me/${cleanPhone.length === 10 ? '91' + cleanPhone : cleanPhone}?text=${encodeURIComponent('Hello ' + (customer_name || 'Customer') + ', regarding your InPinch enquiry #' + enquiry_id + ' for ' + (service_type || 'service') + ':')}` : null;

  const content = `
    <p style="font-size: 14px; line-height: 1.6; color: #333;">Hello <strong>${merchant_name || store_name || 'Partner'}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6; color: #444;">
      You have received a new service enquiry from a resident customer on the <strong>InPinch Marketplace</strong>!
    </p>

    <div style="background-color: #FAF9F6; border: 1px solid #E0D5C3; border-radius: 12px; padding: 20px; margin: 20px 0;">
      <h3 style="margin: 0 0 14px; font-size: 14px; color: #0A1428; text-transform: uppercase; letter-spacing: 1px;">📋 Enquiry #${enquiry_id} Details</h3>
      <table style="width: 100%; font-size: 13px; color: #4A5568; line-height: 1.8; border-collapse: collapse;">
        <tr>
          <td style="width: 35%; font-weight: 600; color: #2D3748;">Service Requested:</td>
          <td><strong style="color: #0A1428;">${service_type || 'General Service'}</strong></td>
        </tr>
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Customer Name:</td>
          <td>${customer_name || 'Resident'}</td>
        </tr>
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Contact Phone:</td>
          <td><strong style="color: #166534;">${customer_phone || 'Not provided'}</strong></td>
        </tr>
        ${preferred_time ? `
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Preferred Time:</td>
          <td>${preferred_time}</td>
        </tr>` : ''}
        ${society_name || sector ? `
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Location / Society:</td>
          <td>${[society_name, sector].filter(Boolean).join(', ')}</td>
        </tr>` : ''}
        <tr>
          <td style="font-weight: 600; color: #2D3748;">Received Time:</td>
          <td>${created_at || (new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST')}</td>
        </tr>
      </table>

      ${description ? `
      <div style="margin-top: 16px; padding-top: 14px; border-top: 1px dashed #E0D5C3;">
        <span style="font-weight: 600; color: #2D3748; display: block; margin-bottom: 6px;">Customer Notes / Description:</span>
        <div style="background-color: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 8px; padding: 12px 14px; font-size: 13px; color: #2D3748; line-height: 1.5; font-style: italic;">
          "${description}"
        </div>
      </div>` : ''}
    </div>

    <!-- Quick Action Buttons -->
    <div style="text-align: center; margin: 24px 0 10px;">
      ${telLink ? `<a href="${telLink}" style="background-color: #0A1428; color: #C5A880; font-weight: 700; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-size: 13px; display: inline-block; margin-right: 8px;">📞 CALL CUSTOMER</a>` : ''}
      ${whatsappLink ? `<a href="${whatsappLink}" style="background-color: #25D366; color: #FFFFFF; font-weight: 700; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-size: 13px; display: inline-block;">💬 WHATSAPP</a>` : ''}
    </div>
  `;

  return baseContainer(`🔔 New Service Request #${enquiry_id}`, '#0A1428', content);
}

module.exports = {
  otpTemplate,
  welcomeTemplate,
  subscriptionExpiryTemplate,
  renewalSuccessTemplate,
  invoiceTemplate,
  passwordResetSuccessTemplate,
  verificationTemplate,
  loginAlertTemplate,
  serviceEnquiryTemplate
};
