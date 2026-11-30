import { NextResponse } from 'next/server'

/** A small self-contained HTML answer for sign-in problems (no app layout, no styles to load, no session needed). */
export function plainPage(status: number, message: string) {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>J-Motion</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">` +
    `<h1 style="font-size:1.25rem">J-Motion</h1><p>${message}</p></body></html>`
  return new NextResponse(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}
