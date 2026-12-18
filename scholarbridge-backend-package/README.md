# ScholarBridge backend package

This package keeps the existing ScholarBridge page design and connects its account and document features to the existing Supabase project. The HTML has only nonvisual wiring changes for secure direct-to-private-storage upload; the page layout and styling are retained.

## Existing Supabase setup

The connected ScholarBridge project already has the required `profiles`, `saved_schemes`, `applications`, and `documents` tables with row-level security enabled. It also already has a private `scholarbridge-documents` Storage bucket (10 MB maximum; PDF, JPG, PNG only) with owner-folder policies. No schema reset or extra bucket is needed.

## Vercel environment variables

The API accepts either existing variable names:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` (a publishable key or legacy anon key)

or server-side aliases:

- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`

Set the URL and publishable/anon key for Production. Do not use a database connection string, `service_role` key, or secret key. The API never needs those values.

## Install in the current GitHub project

1. Keep the Vercel project Root Directory set to `scholarbridge-supabase`.
2. In GitHub, open that folder. Replace its `index.html`, `package.json`, and `api/[...path].js` with the matching files from this package. Keep the paths exactly as shown.
3. Commit the replacement files to `main`. Vercel will create a new deployment and install the pinned Supabase SDK dependency.
4. Open the new Production deployment and use **Visit**.
5. Create an account. If email confirmation is enabled in Supabase, confirm the email first and then sign in.
6. Save a profile, then test a PDF/JPG/PNG under 10 MB in Documents.

## What document checks mean

The site checks the uploaded file's actual format and SHA-256 hash, reads text on the student's device, and flags extracted profile-field differences for human review. Files stay in a private bucket and each user's records are protected by row-level security. These checks do **not** prove that a certificate is genuine. Official issuer verification requires an authorized DigiLocker/API Setu or issuer integration, which this project does not currently have.

## Privacy and account safety

The browser sends OCR text only after the existing consent checkbox is selected. It is stored with that user's private document record so the page can display the preliminary report. Never put a service-role key, database password, or `POSTGRES_URL` into the website or this repository.
