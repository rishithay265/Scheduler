// One place for environment variables, so a missing one fails with a clear
// message instead of an "undefined" somewhere deep in a request.

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing environment variable ${name}. See .env.example.`);
  return value;
}

export const publicEnv = {
  get supabaseUrl() {
    return required("NEXT_PUBLIC_SUPABASE_URL", process.env.NEXT_PUBLIC_SUPABASE_URL);
  },
  get supabaseKey() {
    return required(
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    );
  },
};

export const serverEnv = {
  get supabaseServiceKey() {
    return required(
      "SUPABASE_SERVICE_ROLE_KEY",
      process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SECRET_KEY,
    );
  },
  get appUrl() {
    return required("APP_URL", process.env.APP_URL).replace(/\/$/, "");
  },
  get xClientId() {
    return required("X_CLIENT_ID", process.env.X_CLIENT_ID);
  },
  get xClientSecret() {
    return required("X_CLIENT_SECRET", process.env.X_CLIENT_SECRET);
  },
  get metaAppId() {
    return required("META_APP_ID", process.env.META_APP_ID);
  },
  get metaAppSecret() {
    return required("META_APP_SECRET", process.env.META_APP_SECRET);
  },
  /** The Facebook Login for Business configuration that signs people in for Instagram. */
  get instagramLoginConfigId() {
    return required("INSTAGRAM_LOGIN_CONFIG_ID", process.env.INSTAGRAM_LOGIN_CONFIG_ID);
  },
  isConfigured(platform: "x" | "instagram") {
    return platform === "x"
      ? Boolean(process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET)
      : Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET && process.env.INSTAGRAM_LOGIN_CONFIG_ID);
  },
};
