# Command Central Web Push

The installable staff app is at `/command-central/app/`. It uses the live Command Central inbox, tasks and staff authorization. Notifications contain the alert ID and generic text. The installed app loads alert details after sign-in.

## Enable dispatch

1. Confirm that the Command Central database functions and `private.xgl_command_alerts` are installed. Apply the Web Push migration.
2. Generate a dedicated Web Push VAPID keypair with `npx web-push@3.6.7 generate-vapid-keys --json`. Store the private key in the Edge Function secrets. Store the public key in the same secrets and insert it into the database so the staff app can subscribe.

   ```sql
   insert into private.xgl_command_web_config(public_key) values ('PUBLIC_KEY')
   on conflict (singleton) do update set public_key=excluded.public_key;
   ```

3. Set the Edge Function secrets `XGL_WEB_VAPID_SUBJECT` (an XGL contact in `mailto:` format), `XGL_WEB_VAPID_PUBLIC_KEY`, `XGL_WEB_VAPID_PRIVATE_KEY`, and `COMMAND_WEB_DISPATCH_SECRET` (a unique random value of at least 32 characters). The browser only receives the public key.
4. Deploy `xgl-command-web-push` with gateway JWT checking disabled. The function checks the separate dispatch secret before accessing the database. Store the full function URL and matching dispatch secret in Supabase Vault as `xgl_command_web_dispatch_url` and `xgl_command_web_dispatch_secret`, then schedule a dispatch once per minute.

   ```sql
   select cron.schedule('xgl-command-web-push', '* * * * *', $schedule$
     select net.http_post(
       url := (select decrypted_secret from vault.decrypted_secrets where name = 'xgl_command_web_dispatch_url'),
       headers := jsonb_build_object(
         'Content-Type', 'application/json',
         'x-command-dispatch-secret',
         (select decrypted_secret from vault.decrypted_secrets where name = 'xgl_command_web_dispatch_secret')
       ),
       body := '{}'::jsonb,
       timeout_milliseconds := 90000
     );
   $schedule$);
   ```

5. Open the HTTPS staff app in Safari, add it to the iPhone Home Screen, and launch it from the icon. Sign in, enable notifications, send a test push, and lock the phone. Tap the notification and confirm it focuses the matching inbox item. Repeat from another supported browser to verify separate device registration.
