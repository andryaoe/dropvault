export function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedConfig = (env.ALLOWED_ORIGIN || "*").trim();

  let allowOrigin = "*";
  if (allowedConfig !== "*") {
    const allowedList = allowedConfig.split(",").map((s) => s.trim()).filter(Boolean);
    if (allowedList.includes(origin)) {
      allowOrigin = origin;
    } else if (allowedList.length > 0) {
      allowOrigin = allowedList[0];
    }
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, X-File-Name, X-File-Type, X-Has-Thumb, X-Collection-Password",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Disposition",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

export function jsonResponse(data, status = 200, request, env, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...getCorsHeaders(request, env),
      ...extraHeaders
    }
  });
}

export function errorResponse(message, status = 400, request, env) {
  return jsonResponse({ error: message }, status, request, env);
}
