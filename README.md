# Gym website (static site + Netlify function + Salesforce)

## Deploy (free)
1. Push this folder to GitHub, then Netlify > Add new site > Import from Git. (Or drag the folder onto app.netlify.com/drop.)
2. Site settings > Environment variables:
   - SF_INSTANCE_URL      https://yourorg.my.salesforce.com
   - SF_CLIENT_ID / SF_CLIENT_SECRET   from your External Client App (OAuth client credentials flow, run-as an Integration User)
   - SF_REGISTER_FLOW     API name of your autolaunched registration flow
   - WA_PHONE_NUMBER_ID, WA_TOKEN      Meta WhatsApp Cloud API
   - WA_OTP_TEMPLATE      approved authentication template name (default login_otp)
   - APP_SECRET           any long random string
3. Until the API works, the site shows sample plans/trainers so you can preview the design.

## Salesforce things to match
Object/field API names used in api.js (edit if yours differ):
- Membership_Plan__c: Membership_Type__c, Plan_Duration__c, Plan_Price__c
- Gym_Member__c: Phone__c, Registration_Date__c, Registration_End_Date__c, Total_Amount__c, Amount_Paid__c, Amount_Remaining__c, Membership_Plan__c
- Trainer__c (new): Photo_URL__c, Speciality__c, Bio__c
- Contact form creates a Lead.
Registration flow input variables (make them "Available for input"):
memberName, phone, email, gender, age, height, weight, planId, subscriptionDuration, paymentMode, amountPaid, whatsappOptIn.
The flow should compute Total_Amount__c from the plan price, never from the browser.
Integration User needs read on the objects above, create on Lead, and permission to run the flow.

## Known limits
No rate limiting on OTP requests: add Netlify rate limiting or Cloudflare in front before going live.
Developer Edition orgs are for development, not guaranteed production use.
