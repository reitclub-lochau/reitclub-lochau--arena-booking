import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405
    });
  }

  const secret = Deno.env.get("BOOKING_PUSH_SECRET");

  if (!secret || req.headers.get("x-booking-secret") !== secret) {
    return Response.json({
      error: "Nicht autorisiert"
    }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ success: false, error: "Ungueltiger Request" }, { status: 400 });
    }
    const mode = body.mode ?? "test";
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (mode !== "test" && mode !== "send_test" && mode !== "production") {
      return Response.json({ success: false, error: "Modus nicht freigegeben" }, { status: 400 });
    }
    const sendTest = mode === "send_test";
    const production = mode === "production";
    const deadline = Date.now() + 20000;
    if (sendTest && ![body.event_id, body.user_id, body.device_id].every(
      v => typeof v === "string" && uuid.test(v)
    )) {
      return Response.json({ success: false, error: "Drei Test-IDs erforderlich" }, { status: 400 });
    }

    webpush.setVapidDetails(
    Deno.env.get("VAPID_SUBJECT")!,
    Deno.env.get("VAPID_PUBLIC_KEY")!.trim(),
    Deno.env.get("VAPID_PRIVATE_KEY")!
        .trim()
        .replace(/\s/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "")
);
    const db = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Production is fail-closed: both the switch and a valid start time are required.
    async function readControl() {
      const { data, error } = await db.from("app_booking_push_control")
        .select("enabled,start_at").eq("id", 1).maybeSingle();
      if (error) throw error;
      return data;
    }
    const control = production ? await readControl() : null;
    const startAt = control?.start_at;
    if (production && (control?.enabled !== true || !startAt ||
        !Number.isFinite(Date.parse(startAt)))) {
      return Response.json({ success: true, mode, enabled: false, sent: 0 });
    }
    async function stillEnabled() {
      if (!production) return true;
      const current = await readControl();
      return current?.enabled === true && current.start_at === startAt;
    }
    const deliveryTable = production
      ? "app_booking_push_deliveries" : "app_booking_push_test_deliveries";

    // Page through eligible recipients, rather than silently using an API row cap.
    async function allRows(makeQuery: () => any) {
      const rows: any[] = [];
      for (let offset = 0; ; offset += 500) {
        const { data, error } = await makeQuery().range(offset, offset + 499);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < 500) return rows;
      }
    }

    let eventQuery = db
      .from("app_notification_events")
      .select("*")
      .is("processed_at", null)
      .gte("created_at", production ? startAt! : "2026-11-25T14:00:00+01:00")
      .order("created_at").order("id")
      .limit(production ? 10 : 100);
    if (sendTest) eventQuery = eventQuery.eq("id", body.event_id);
    const { data: events, error: eventError } = await eventQuery;

    if (eventError) throw eventError;

    const settings = await allRows(() => db
      .from("app_notification_settings").select("*")
      .eq("push_enabled", true).order("user_id"));
    const members = await allRows(() => db.from("members").select("id")
      .eq("active", true).eq("approved", true).order("id"));
    const activeIds = new Set(members.map(m => m.id));
    const registeredDevices = await allRows(() => db.from("app_push_subscriptions")
      .select("id, user_id, endpoint, p256dh, auth_key").order("id"));

console.log("Registrierte Geraete:", registeredDevices.length);
const deviceUserIds = new Set(
  registeredDevices.map(d => d.user_id)
);
    const today = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Berlin"
    }).format(new Date());
    const currentTime = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
}).format(new Date());
const isQuietTime = (setting: any) => {
  if (!setting.quiet_hours_enabled) return false;

  const start = (setting.quiet_start || "22:00").slice(0, 5);
  const end = (setting.quiet_end || "06:00").slice(0, 5);

  if (start === end) return false;

  if (start < end) {
    return currentTime >= start && currentTime < end;
  }

  return currentTime >= start || currentTime < end;
};
  const facilityFields: Record<string, string> = {
      halle: "facility_halle",
      gross: "facility_gross",
      klein: "facility_klein",
      longierzirkel: "facility_longierzirkel"
    };

    let recipients = 0;
    let sent = 0;
    let failed = 0;
    let duplicate = 0;
    let processed = 0;
    let stopped = false;

    eventLoop: for (const event of events || []) {
      if (production && (Date.now() >= deadline || !await stillEnabled())) {
        stopped = true;
        break;
      }
      const { data: valid, error: validationError } = await db.rpc(
        "app_booking_push_event_valid", { p_event_id: event.id }
      );
      if (validationError) throw validationError;
      if (valid !== true) {
        if (production) {
          if (!await stillEnabled()) { stopped = true; break; }
          const { error: skipError } = await db.from("app_notification_events")
            .update({ processed_at: new Date().toISOString() })
            .eq("id", event.id).is("processed_at", null);
          if (skipError) throw skipError;
          processed++;
        }
        continue;
      }
      for (const setting of settings || []) {

        if (sendTest && setting.user_id !== body.user_id) continue;
        if (!activeIds.has(setting.user_id)) continue;
if (!deviceUserIds.has(setting.user_id)) continue;
if (isQuietTime(setting)) continue;
        const field = facilityFields[event.facility_id];
        const oldField = facilityFields[event.old_facility_id];

        const selectedFacility =
          (field && setting[field] === true) ||
          (event.event_type === "booking_changed" &&
           oldField && setting[oldField] === true);

        if (!selectedFacility) continue;

        const own = event.member_id === setting.user_id;

        let allowed = false;

        switch (event.event_type) {

          case "booking_created":
            allowed = own
              ? setting.own_bookings
              : setting.new_bookings &&
                (!setting.today_only ||
                 event.booking_date === today);
            break;

          case "booking_cancelled":
            allowed = setting.cancellations &&
              (!setting.cancellations_today_only ||
               event.booking_date === today);
            break;

          case "booking_changed":
            allowed = setting.booking_changes;
            break;

          case "fully_booked":
            allowed = setting.fully_booked;
            break;

          case "slot_available":
            allowed = setting.slot_available;
            break;
        }
if (allowed) {
  recipients++;

  const devices = registeredDevices.filter(
    d => d.user_id === setting.user_id
  );

  for (const device of devices) {
    if (!sendTest && !production) continue;
    if (sendTest && device.id !== body.device_id) continue;
    if (production && (Date.now() >= deadline || !await stillEnabled())) {
      stopped = true;
      break eventLoop;
    }

    // Only allow known Web Push providers; never send to arbitrary URLs.
    try {
      const endpoint = new URL(device.endpoint);
      const host = endpoint.hostname;
      const trusted = host === "fcm.googleapis.com" ||
        host === "updates.push.services.mozilla.com" ||
        host === "web.push.apple.com" ||
        host.endsWith(".push.apple.com") ||
        host.endsWith(".notify.windows.com");
      if (endpoint.protocol !== "https:" || !trusted ||
          endpoint.username || endpoint.password || endpoint.port) {
        failed++;
        continue;
      }
    } catch {
      failed++;
      continue;
    }

    // Reserve before sending. A repeated or concurrent test cannot send again.
    const { error: reserveError } = await db
      .from(deliveryTable)
      .insert({ event_id: event.id, subscription_id: device.id, status: "reserved" });
    if (reserveError?.code === "23505") {
      duplicate++;
      continue;
    }
    if (reserveError) throw reserveError;

    let status = "unknown";
    let httpStatus: number | null = null;
    try {
      const facilityNames: Record<string, string> = {
        halle: "Reithalle", gross: "Großer Reitplatz",
        klein: "Kleiner Reitplatz", longierzirkel: "Longierzirkel"
      };
      const labels: Record<string, string> = {
        booking_created: "Neue Buchung", booking_cancelled: "Stornierung",
        booking_changed: "Buchung geändert", fully_booked: "Vollständig belegt",
        slot_available: "Wieder ein Platz frei"
      };
      const date = String(event.booking_date || "");
      const dateLabel = /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? date.split("-").reverse().join(".") : date;
      const hour = event.start_hour;
      const minute = event.start_minute ?? 0;
      const duration = event.duration_minutes ?? 60;
      const formatTime = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
      const start = hour * 60 + minute;
      const timeLabel = Number.isInteger(hour) && hour >= 7 && hour <= 20 &&
        [0, 30].includes(minute) && [30, 60].includes(duration) && start + duration <= 1260
        ? `${formatTime(start)}–${formatTime(start + duration)} Uhr` : "";
      const when = [dateLabel, timeLabel].filter(Boolean).join(" · ");
      const payload = JSON.stringify({
        title: production ? "Reitclub Lochau" : "Reitclub Lochau – Test",
        body: `${labels[event.event_type] || "Buchungsereignis"}: ${facilityNames[event.facility_id] || "Reitfläche"}${when ? "\n" + when : ""}`,
        tag: (production ? "booking-" : "booking-test-") + event.id
      });
      const result = await webpush.sendNotification({
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth_key }
      }, payload, { TTL: 300, timeout: 10000 });
      httpStatus = result.statusCode;
      status = "accepted";
      sent++;
    } catch (err) {
      const code = (err as any)?.statusCode;
      httpStatus = typeof code === "number" ? code : null;
      status = httpStatus === 404 || httpStatus === 410 ? "expired" :
        httpStatus !== null ? "failed" : "unknown";
      failed++;
      console.log("Booking-Push-Status:", status, httpStatus);
    }
    const { error: updateError } = await db
      .from(deliveryTable)
      .update({ status, http_status: httpStatus, finished_at: new Date().toISOString() })
      .eq("event_id", event.id)
      .eq("subscription_id", device.id);
    if (updateError) throw updateError;
    // Expired subscriptions are recorded, not deleted automatically.
    // Ambiguous failures/reservations are intentionally not retried blindly.
  }
}
      }
      if (production) {
        if (!await stillEnabled()) { stopped = true; break; }
        const { error: processedError } = await db.from("app_notification_events")
          .update({ processed_at: new Date().toISOString() })
          .eq("id", event.id).is("processed_at", null);
        if (processedError) throw processedError;
        processed++;
      }
    }

    console.log("Buchungsereignisse:", events?.length || 0);
    console.log("Passende Empfaengerzuordnungen:", recipients);

    return Response.json({
      success: true,
      pending_events: events?.length || 0,
      matching_recipients: recipients,
      mode,
      sent,
      failed,
      duplicate,
      processed,
      stopped
    });

  } catch (error) {
    console.error("Empfaengerauswahl fehlgeschlagen:",
    error instanceof Error
        ? error.name
        : (error as any)?.code || "Unbekannter Fehler"
);
    

    return Response.json({
      success: false
    }, { status: 500 });
  }
});
