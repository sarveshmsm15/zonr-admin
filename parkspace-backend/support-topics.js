'use strict';
module.exports=[
  {
    "group": "Booking",
    "category": "booking",
    "question": "How do I book a parking space?",
    "answer": "Choose a published space, an accepted vehicle and plan, then choose times and review the price. Your request waits for the host to accept it.",
    "handoff": false
  },
  {
    "group": "Booking",
    "category": "booking",
    "question": "My host has not accepted my booking.",
    "answer": "Open Your bookings to check the latest status. A pending request is not a confirmed reservation. Select your booking below and ask the support team to review if needed.",
    "handoff": true
  },
  {
    "group": "Booking",
    "category": "booking",
    "question": "Where is my booking ID?",
    "answer": "Your booking ID appears on the highlighted booking card, payment page and entry QR. Select a booking in this conversation to include its ID without typing.",
    "handoff": false
  },
  {
    "group": "Booking",
    "category": "booking",
    "question": "How do I change my booking time?",
    "answer": "A confirmed price and parking period cannot be edited by chat. Before the booking starts, cancel if permitted and request the correct time; review any payment or refund separately.",
    "handoff": false
  },
  {
    "group": "Booking",
    "category": "booking",
    "question": "I cannot find my booked parking space.",
    "answer": "Open Directions & reminders for the entrance route. Host contact unlocks after host confirmation and accepted payment. Select this booking and connect to support if you need help.",
    "handoff": true
  },
  {
    "group": "Booking",
    "category": "booking",
    "question": "How do I cancel a booking?",
    "answer": "Use Your bookings → Cancel booking before its start. New bookings under the 25 October 2026 policy receive 50% of the verified parking payment and platform fee after customer cancellation, with a separate manually recorded refund transfer. Existing bookings retain their agreed policy. Service failure, duplicate debits and statutory remedies are reviewed separately. For a started stay, select the booking and ask support to review.",
    "handoff": false
  },
  {
    "group": "Booking",
    "category": "booking",
    "question": "My booking was declined or cancelled.",
    "answer": "The host decision appears in Your bookings and notifications. You may choose another space. A previous payment needs a separate support/refund review; do not assume it was refunded.",
    "handoff": true
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "How can I pay with any UPI app?",
    "answer": "Scan the payment QR first as the recommended option. The receiver is SARVESH MARAN.M at zonrmsm@ptyes. You may also choose an installed compatible UPI app; if its link fails, open Pay manually, copy this UPI ID and enter the exact total in your payment app. After paying, return and click I have paid · request bank review. Bank approval is still required.",
    "handoff": false
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "The payment app says bank limit exceeded.",
    "answer": "A bank or payment-app restriction can reject a payment link. ZONR cannot override that limit. Check whether money was debited, use the QR or manual option only if it was not, and ask your bank/acquirer about restrictions. Do not reduce or split the booking amount to bypass a limit.",
    "handoff": true
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "Money was debited but payment is pending.",
    "answer": "Do not pay again while a debit is uncertain. Return to Payment details, request review if you have paid, select the booking here and contact support. A screenshot or app callback is not bank settlement.",
    "handoff": true
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "Why is there a 180-second review timer?",
    "answer": "This is the team’s review target, not automatic approval or a guaranteed response time. If it expires, payment remains under review until the team responds.",
    "handoff": false
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "The team says not paid. Can I pay again?",
    "answer": "Read the highlighted payment-team message. Only a decision explicitly marking funds not received enables a new payment attempt. An uncertain result stays blocked; contact support before retrying if debited.",
    "handoff": false
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "Where is my parking entry QR?",
    "answer": "Open the booking or accepted payment and select Show parking entry QR. The booking must be confirmed and its payment accepted, or its required charges fully covered. Unpaid, cancelled, refunded and expired entries stay blocked.",
    "handoff": false
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "How long is my entry QR valid?",
    "answer": "The entry window is the booked duration plus two hours from payment approval: three hours for a one-hour booking. It does not extend paid parking time. The screen shows its live countdown and booked times separately.",
    "handoff": false
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "My entry QR will not scan.",
    "answer": "Use the parking entry QR, not the UPI payment QR. The signed-in host must own this space, and the pass must remain paid, confirmed and within its entry window. Select the booking so support can investigate.",
    "handoff": true
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "I paid twice or need a refund.",
    "answer": "Select the booking and connect to support. Refunds are reviewed separately and require a genuine completed bank transfer record. Chat does not automatically issue a refund.",
    "handoff": true
  },
  {
    "group": "Payments & QR",
    "category": "payment",
    "question": "Why are directions and Call host locked?",
    "answer": "Exact directions and the host’s name and phone unlock only after the booking is confirmed and payment is verified, or the charges are fully covered. A paid declaration alone does not unlock them. Return to Payment and request bank review after paying.",
    "handoff": false
  },
  {
    "group": "Vehicles & EV",
    "category": "app",
    "question": "Which vehicle documents must I upload?",
    "answer": "Upload a clear driving licence, the vehicle RC / registration certificate, and a vehicle photo showing its number plate. Documents are private to your account and authorized reviewers. Your vehicle must be approved before booking.",
    "handoff": false
  },
  {
    "group": "Vehicles & EV",
    "category": "app",
    "question": "My vehicle verification was rejected.",
    "answer": "Open Vehicle verifications, read the reviewer’s reason, correct the details and upload all required documents before resubmitting.",
    "handoff": true
  },
  {
    "group": "Vehicles & EV",
    "category": "app",
    "question": "How do I add an electric vehicle?",
    "answer": "Choose the vehicle type, enable Electric vehicle, enter battery capacity and unit, voltage for mAh, and charging connector. Battery health is optional and owner reported.",
    "handoff": false
  },
  {
    "group": "Vehicles & EV",
    "category": "app",
    "question": "How is EV charging charged?",
    "answer": "EV charging uses actual start/end kWh meter readings and the recorded selling tariff. Battery percentage is informational. Review and pay the separate measured charging bill after the session.",
    "handoff": false
  },
  {
    "group": "Vehicles & EV",
    "category": "app",
    "question": "My charging units or bill look wrong.",
    "answer": "Select the booking and request support review before accepting an incorrect bill. Do not substitute battery percentage for measured kWh.",
    "handoff": true
  },
  {
    "group": "Hosting",
    "category": "host",
    "question": "How do I publish a new parking space?",
    "answer": "Use Host → Add new space. Add authority proof, parking photos, entrance pin, accepted vehicles, plans, car/bike prices, amenities and private payout details. One admin approval publishes a complete submission.",
    "handoff": false
  },
  {
    "group": "Hosting",
    "category": "host",
    "question": "How do I save or resume my draft?",
    "answer": "Save draft is highlighted below payer details. Resume it from Your parking spaces. Drafts save text, not selected image bytes, so reselect photos before submitting.",
    "handoff": false
  },
  {
    "group": "Hosting",
    "category": "host",
    "question": "Can cars and bikes have different prices?",
    "answer": "Yes. Set separate car and bike plan prices when adding or editing a space. Admin can update them on the website. Existing booking quotes do not change when future prices are edited.",
    "handoff": false
  },
  {
    "group": "Hosting",
    "category": "host",
    "question": "How do I change my photos or amenities?",
    "answer": "Open Edit details & manage. Submit the changes for admin review. Correct roof cover, side cover, CCTV, gated access and accepted vehicles independently.",
    "handoff": false
  },
  {
    "group": "Hosting",
    "category": "host",
    "question": "How do I scan a customer entry QR?",
    "answer": "Tap Scan customer entry QR in Host. Match the returned customer and vehicle with the arrival. Only an authenticated scan of an eligible paid pass records arrival.",
    "handoff": false
  },
  {
    "group": "Hosting",
    "category": "host",
    "question": "When will I receive my host payment?",
    "answer": "A verified customer payment and your host QR scan are required before the booking enters the admin payout queue. Admin arranges the bank transfer separately and records its receipt; a scan does not itself send money.",
    "handoff": true
  },
  {
    "group": "Hosting",
    "category": "host",
    "question": "My host listing or payout needs help.",
    "answer": "Select the related booking when available and connect to the support team. Keep bank credentials, passwords and OTPs out of chat.",
    "handoff": true
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "How do I change my profile photo or name?",
    "answer": "Tap your profile identity card. Use the photo/reputation area to update your photo, and edit your name and phone through profile details.",
    "handoff": false
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "How do referrals and rewards work?",
    "answer": "Share your code/link from Referrals and rewards. Referred members may enter it during profile completion. Rewards depend on configured qualifying completed bookings. Download requests are not proof of app installation.",
    "handoff": false
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "My coupon or referral reward is missing.",
    "answer": "Check the coupon audience, expiry, minimum parking charge and usage limit. EV charging and platform fees are excluded. Select the booking and ask support to review eligibility.",
    "handoff": true
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "Where can I see old notifications?",
    "answer": "The main inbox shows recent notifications. Open Profile → Notification preferences → Notification history for the retained history.",
    "handoff": false
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "How do I enable or deny device access?",
    "answer": "Open Profile → Device permissions. Location is optional; camera is needed for capture/scanning and the system gallery picker shares chosen photos only. You can change permission in device settings.",
    "handoff": false
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "Why is my current location or search wrong?",
    "answer": "Allow foreground location and enable the phone’s Location Services. Use the locate button, choose a nearby radius, or browse a city manually. The simulator uses its configured test GPS position.",
    "handoff": false
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "How do I update the application?",
    "answer": "Open Profile → App updates for the installed version and release page. Android uses the signed APK; iPhone distribution uses the build or TestFlight invitation supplied by ZONR.",
    "handoff": false
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "How can I access or correct my data?",
    "answer": "Open the privacy policy or connect to support for account access/correction. Requests are reviewed against account ownership.",
    "handoff": true
  },
  {
    "group": "Account, offers & permissions",
    "category": "account",
    "question": "I want to request account deletion.",
    "answer": "This creates a support request for review; it does not immediately delete your account. Records needed for unresolved transactions or applicable obligations may require separate review.",
    "handoff": true
  },
  {
    "group": "Get more help",
    "category": "other",
    "question": "I still need help with a different issue.",
    "answer": "We’re connecting you to our customer support team. Your selected issue and booking reference, if selected, are saved. Staff replies will appear in this conversation when available.",
    "handoff": true
  },
  {
    "group": "Get more help",
    "category": "other",
    "question": "Please contact me using my profile phone number.",
    "answer": "Your request for a callback is saved for the team. They can review the phone number on your account. A callback time is not guaranteed; keep this conversation available.",
    "handoff": true
  },
  {
    "group": "Get more help",
    "category": "other",
    "question": "The issue is not resolved yet.",
    "answer": "The ticket remains available for support review. Select the affected booking when relevant; the team will respond here when available.",
    "handoff": true
  },
  {
    "group": "Get more help",
    "category": "other",
    "question": "Thank you, that answers my question.",
    "answer": "You’re welcome. Your conversation remains in Your requests. If the issue returns, choose another question here.",
    "handoff": false
  }
];
