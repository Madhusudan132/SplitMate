# SplitMate

**Split bills, not friendships.**

SplitMate is a mobile-first bill-splitting Progressive Web App (PWA) that helps groups divide restaurant expenses based on what each person actually ordered. It combines receipt scanning with item-based expense allocation to reduce manual calculations.

[![React](https://img.shields.io/badge/Frontend-React-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Django](https://img.shields.io/badge/Backend-Django-092E20?logo=django)](https://www.djangoproject.com/)
[![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![OCR](https://img.shields.io/badge/OCR-Tesseract-orange)](https://github.com/tesseract-ocr/tesseract)
[![Live Demo](https://img.shields.io/badge/Live-Demo-black?logo=vercel)](https://split-mate-gilt.vercel.app/)

**[Try SplitMate →](https://split-mate-gilt.vercel.app/)**

## The problem

Equal bill splitting can be unfair when friends order different meals or share only selected dishes. SplitMate simplifies this process by converting a receipt into editable items and allowing users to allocate expenses to the people who consumed them.

## Features

- Scan a receipt using a camera or upload an image.
- Extract item names, quantities and prices using OCR.
- Review and manually correct recognized receipt details.
- Assign individual and shared items to group members.
- Calculate individual amounts using item-based splitting.
- Use a responsive, mobile-first interface with light and dark themes.
- Install the application on compatible devices through PWA support.

## How it works

1. Upload or capture a restaurant receipt.
2. Review the extracted items and correct any recognition errors.
3. Add the people sharing the bill.
4. Assign each item to the relevant people.
5. Review the calculated individual totals.

## Screenshots

<!-- Add actual application screenshots to docs/screenshots/ and uncomment this section.
| Home | Receipt scanning | Extracted items |
| --- | --- | --- |
| ![Home](docs/screenshots/01-home.png) | ![Scan receipt](docs/screenshots/02-scan.png) | ![Extracted items](docs/screenshots/03-extracted-items.png) |

| Item allocation | Final split | Dark mode |
| --- | --- | --- |
| ![Allocation](docs/screenshots/04-allocation.png) | ![Final split](docs/screenshots/05-summary.png) | ![Dark mode](docs/screenshots/06-dark-mode.png) |
-->

Explore the [live application](https://split-mate-gilt.vercel.app/) to see the interface.

## Technology stack

| Layer | Technologies |
| --- | --- |
| Frontend | React, JavaScript, HTML, CSS, Vite |
| Backend | Python, Django, Django REST Framework |
| OCR and image processing | Tesseract OCR, pytesseract, OpenCV, Pillow, NumPy |
| Deployment | Vercel (frontend), Render (backend) |
| Version control | Git, GitHub |

## System architecture

```mermaid
flowchart LR
    A[Receipt image] --> B[React PWA]
    B -->|Multipart image upload| C[Django REST API]
    C --> D[Image preprocessing]
    D --> E[Tesseract OCR]
    E --> F[Receipt parsing and validation]
    F -->|JSON response| B
    B --> G[Review and item allocation]
    G --> H[Individual bill totals]
```

## Repository structure

```text
SplitMate/
├── backend/              # Django API and OCR processing
├── frontend/             # React PWA
├── blueleaf_receipt.png   # Sample receipt
├── receipt.jpg            # Sample receipt
└── .gitignore
```

## Local development

### Prerequisites

- Git
- Node.js and npm
- Python 3.12 (development environment)
- Tesseract OCR installed separately and available on PATH, or configured through `TESSERACT_CMD` where supported

### Clone the repository

```bash
git clone https://github.com/Madhusudan132/SplitMate.git
cd SplitMate
```

### Start the backend

```bash
cd backend
python -m venv .venv
```

Activate the environment on Windows PowerShell:

```powershell
.\.venv\Scripts\Activate.ps1
```

On macOS/Linux:

```bash
source .venv/bin/activate
```

```bash
pip install -r requirements.txt
python manage.py migrate
python manage.py runserver
```

The default Django development server is `http://127.0.0.1:8000/`.

Verify Tesseract installation with `tesseract --version`. If necessary, configure the executable path for your operating system. Keep secrets in environment variables, not in version control.

### Start the frontend

In a separate terminal, from the repository root:

```bash
cd frontend
npm install
npm run dev
```

Open the URL printed by Vite (typically `http://localhost:5173/`). Ensure the frontend API configuration points to the local Django server for local development and that Django permits the frontend origin.

## API overview

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/status/` | Application and OCR status |
| POST | `/api/scan-receipt/` | Upload and process a receipt image |

The scan endpoint accepts a multipart image upload and returns recognized receipt information for review.

## Engineering challenges

- Handling inconsistent receipt layouts and image quality.
- Improving text recognition through image preprocessing.
- Parsing quantities and monetary values from noisy OCR output.
- Validating extracted values and supporting manual corrections.
- Integrating a React interface with a Django API and deploying both services.

## Limitations

OCR accuracy depends on receipt layout, lighting, resolution and print quality. Always review extracted values before relying on calculated totals. The application is not a payment processor.

## Developer

**Madhusudan Suthar** — Software Developer

[GitHub](https://github.com/Madhusudan132) · [LinkedIn](https://www.linkedin.com/in/madhusudansuthar/)

Feedback, suggestions and issue reports are welcome through [GitHub Issues](https://github.com/Madhusudan132/SplitMate/issues).
