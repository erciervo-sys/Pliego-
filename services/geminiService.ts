import { GoogleGenAI, Type, Schema } from "@google/genai";
import { TenderDocument, AnalysisResult } from "../types";
// @ts-ignore
import * as pdfjsLib from 'pdfjs-dist';

// Configure PDF.js worker
if (typeof window !== 'undefined' && 'Worker' in window) {
  // Dynamically set version to match the imported library to prevent version mismatch errors
  // @ts-ignore
  const version = pdfjsLib.version || (pdfjsLib.default && pdfjsLib.default.version) || '4.0.379';
  pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${version}/build/pdf.worker.min.mjs`;
}

// LAZY INITIALIZATION
const getAiClient = () => {
  const key = process.env.API_KEY;
  if (!key) {
    throw new Error("API Key no encontrada. Configura la variable de entorno API_KEY.");
  }
  return new GoogleGenAI({ apiKey: key });
};

const fileToPart = async (file: File): Promise<{ inlineData: { data: string; mimeType: string } }> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        const base64Data = reader.result.split(',')[1];
        resolve({
          inlineData: {
            data: base64Data,
            mimeType: file.type,
          },
        });
      } else {
        reject(new Error("Failed to read file"));
      }
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
};

const normalizeText = (text: string) => {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
};

// Helper to classify a file based on its name
export const classifyFile = (file: File, url: string = ""): 'ADMIN' | 'TECH' | 'UNKNOWN' => {
  const combinedText = normalizeText(file.name + " " + url);
  
  // Admin keywords
  if (
    combinedText.includes('pcap') || 
    combinedText.includes('admin') || 
    combinedText.includes('clausula') || 
    combinedText.includes('juridico') || 
    combinedText.includes('caratula') || 
    combinedText.includes('bases') ||
    combinedText.includes('anexo')
  ) {
    return 'ADMIN';
  }

  // Tech keywords
  if (
    combinedText.includes('ppt') || 
    combinedText.includes('tecnic') || 
    combinedText.includes('prescrip') || 
    combinedText.includes('memoria') || 
    combinedText.includes('proyecto')
  ) {
    return 'TECH';
  }

  return 'UNKNOWN';
};

// *** FIXED: HYBRID SCANNER (Text + Annotations) ***
// This function now reads plain text URLs, critical for scanned/flat PDFs
export const extractLinksFromPdf = async (file: File): Promise<string[]> => {
  try {
    const arrayBuffer = await file.arrayBuffer();
    
    // Robust import handling for different environments (Vite/Webpack/Jest)
    // @ts-ignore
    const pdfjs = pdfjsLib.getDocument ? pdfjsLib : pdfjsLib.default;
    
    if (!pdfjs) {
        console.error("PDF.js library not loaded correctly.");
        return [];
    }

    const pdfDoc = await pdfjs.getDocument({ data: arrayBuffer }).promise;
    const links: Set<string> = new Set();

    for (let i = 1; i <= pdfDoc.numPages; i++) {
      try {
        const page = await pdfDoc.getPage(i);
        
        // 1. Clickable Annotations
        try {
          const annotations = await page.getAnnotations();
          for (const ant of annotations) {
            if (ant.subtype === 'Link' && ant.url) {
              links.add(ant.url);
            }
          }
        } catch(e) {
           // Ignore annotation errors
        }

        // 2. Text Content Regex (The fix for scanned/flat PDFs)
        try {
          const textContent = await page.getTextContent();
          const textStr = textContent.items.map((item: any) => item.str).join(' ');
          
          // Regex to find http/https OR www. URLs
          // Also looks for common domains like .es/.com/.gob if protocol is missing
          const urlRegex = /((https?:\/\/|www\.)[^\s<>"']+|[a-zA-Z0-9\-\.]+\.(es|com|org|net|gob)\/[^\s<>"']*)/gi;
          
          const matches = textStr.match(urlRegex);
          
          if (matches) {
            matches.forEach(url => {
               // Basic cleanup of trailing punctuation
               let cleanUrl = url.replace(/[.,;)]+$/, "");
               if (cleanUrl.startsWith('www.')) cleanUrl = 'https://' + cleanUrl;
               else if (!cleanUrl.startsWith('http')) cleanUrl = 'https://' + cleanUrl;
               
               links.add(cleanUrl);
            });
          }
        } catch (e) {
          // Ignore text extraction errors
        }
      } catch (pageErr) {
          console.warn(`Error scanning PDF page ${i}`, pageErr);
      }
    }
    return Array.from(links);
  } catch (error) {
    console.error("Failed to extract links with PDF.js", error);
    return [];
  }
};

// Helper to attempt to download a file from a URL to a File object
export const downloadFileFromUrl = async (url: string, defaultPrefix: string): Promise<File | null> => {
  if (!url || (!url.startsWith('http') && !url.startsWith('www'))) return null;
  if (url.startsWith('www')) url = 'https://' + url;

  const tryDownload = async (fetchUrl: string): Promise<{ blob: Blob, filename?: string } | null> => {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000); // 25s timeout per download

      const response = await fetch(fetchUrl, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!response.ok) return null;
      
      const blob = await response.blob();
      
      // Filter out error pages disguised as files
      if (blob.type.includes('text/html') || blob.size < 2000) {
        try {
          const text = await blob.text();
          if (text.includes('<html') || text.includes('Error') || text.includes('Denied')) return null;
        } catch (e) {}
        if (blob.type.includes('text/html')) return null;
      }

      // Try to extract filename from Content-Disposition
      let filename = "";
      const disposition = response.headers.get('Content-Disposition');
      if (disposition && disposition.includes('filename=')) {
        const match = disposition.match(/filename=['"]?([^'"]+)['"]?/);
        if (match && match[1]) filename = match[1];
      }

      return { blob, filename };
    } catch (e) {
      return null;
    }
  };

  try {
    // 1. Try CORS Proxy
    const proxyUrl = `https://corsproxy.io/?${encodeURIComponent(url)}`;
    let result = await tryDownload(proxyUrl);

    // 2. Fallback to AllOrigins
    if (!result) {
      const aoUrl = `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`;
      result = await tryDownload(aoUrl);
    }

    if (!result) return null;

    let { blob, filename } = result;
    
    // Guess filename from URL if missing
    if (!filename) {
       try {
         const urlObj = new URL(url);
         const parts = urlObj.pathname.split('/');
         const lastPart = parts[parts.length - 1];
         // Only use if it looks like a file extension
         if (lastPart && (lastPart.toLowerCase().includes('.pdf') || lastPart.toLowerCase().includes('.zip'))) {
            filename = decodeURIComponent(lastPart);
         }
       } catch(e) {}
    }

    // Determine extension
    let extension = ".pdf";
    if (filename && filename.includes('.')) {
       // Keep existing extension if present
    } else {
      if (blob.type === "application/pdf") extension = ".pdf";
      else if (blob.type.includes("zip")) extension = ".zip";
      else if (blob.type.includes("word")) extension = ".docx";
    }

    const finalName = filename || `${defaultPrefix}_${new Date().getTime()}${extension}`;
    return new File([blob], finalName, { type: blob.type });

  } catch (error) {
    console.warn(`Could not download file from ${url}:`, error);
    return null;
  }
};

// Filter heuristic: Don't probe links that are obviously not files
const isRelevantLink = (url: string): boolean => {
  const lower = url.toLowerCase();
  if (lower.startsWith('mailto:')) return false;
  if (lower.includes('google.com') || lower.includes('facebook') || lower.includes('twitter') || lower.includes('linkedin')) return false;
  if (lower.includes('maps.') || lower.includes('youtube')) return false;
  return true;
}

// Probe a link to see if it's a file we want
export const probeAndDownloadLink = async (url: string): Promise<{ file: File, type: 'ADMIN' | 'TECH' | 'UNKNOWN' } | null> => {
  if (!isRelevantLink(url)) return null;

  const file = await downloadFileFromUrl(url, "doc");
  if (file) {
    // Pass the URL to help classification
    return {
      file,
      type: classifyFile(file, url)
    };
  }
  return null;
};

// --- Parallel Batch Processing ---
export const probeLinksInBatches = async (
  links: string[], 
  onProgress?: (processed: number, total: number) => void
): Promise<{ admin?: File, tech?: File }> => {
  
  const uniqueLinks = Array.from(new Set(links)).filter(isRelevantLink);
  const results: { admin?: File, tech?: File } = {};
  
  // Batch size of 4 to avoid browser connection limits/timeouts
  const BATCH_SIZE = 4;
  let processed = 0;

  for (let i = 0; i < uniqueLinks.length; i += BATCH_SIZE) {
    if (results.admin && results.tech) break;

    const batch = uniqueLinks.slice(i, i + BATCH_SIZE);
    const promises = batch.map(url => probeAndDownloadLink(url));
    
    const batchResults = await Promise.all(promises);

    for (const res of batchResults) {
      if (res && res.file) {
        if (res.type === 'ADMIN' && !results.admin) results.admin = res.file;
        else if (res.type === 'TECH' && !results.tech) results.tech = res.file;
        else if (res.type === 'UNKNOWN') {
           // If we have an unknown file but empty slots, fill them optimistically
           if (!results.admin) results.admin = res.file; 
           else if (!results.tech) results.tech = res.file;
        }
      }
    }
    
    processed += batch.length;
    if (onProgress) onProgress(Math.min(processed, uniqueLinks.length), uniqueLinks.length);
  }

  return results;
};

// Helper to scrape a web page for document links
export const scrapeDocsFromWeb = async (pageUrl: string): Promise<{ adminUrl?: string, techUrl?: string, candidates: string[] }> => {
  if (!pageUrl || !pageUrl.startsWith('http')) return { candidates: [] };

  try {
    const proxyUrl = `https://corsproxy.io/?${encodeURIComponent(pageUrl)}`;
    
    const response = await fetch(proxyUrl);
    if (!response.ok) throw new Error("Proxy response not ok");
    
    const htmlString = await response.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlString, 'text/html');
    const links = Array.from(doc.querySelectorAll('a'));

    let adminUrl: string | undefined;
    let techUrl: string | undefined;
    const candidates: string[] = [];

    const resolveUrl = (href: string) => {
      try {
        if (href.startsWith('http')) return href;
        return new URL(href, pageUrl).href;
      } catch {
        return href;
      }
    };

    for (const link of links) {
      const href = link.getAttribute('href');
      const text = link.textContent || "";
      const title = link.getAttribute('title') || "";
      const className = link.getAttribute('class') || "";
      
      if (!href || href.startsWith('javascript') || href === '#' || href === '/') continue;

      const fullUrl = resolveUrl(href);
      const combinedText = normalizeText(`${text} ${title} ${className} ${href}`);

      const isFile = fullUrl.toLowerCase().endsWith('.pdf') || fullUrl.toLowerCase().endsWith('.zip');
      
      if (isFile || combinedText.includes('descarga') || combinedText.includes('pliego') || combinedText.includes('doc')) {
         candidates.push(fullUrl);
      }

      const isAdmin = (
        combinedText.includes('pcap') || 
        combinedText.includes('clausulas') || 
        combinedText.includes('administrativ') || 
        combinedText.includes('caratula') || 
        combinedText.includes('bases') || 
        combinedText.includes('anexo')
      );

      const isTech = (
        combinedText.includes('ppt') || 
        combinedText.includes('prescripciones') || 
        combinedText.includes('tecnic') || 
        combinedText.includes('memoria') || 
        combinedText.includes('proyecto')
      );

      if (!adminUrl && isAdmin) adminUrl = fullUrl;
      if (!techUrl && isTech) techUrl = fullUrl;
    }

    return { adminUrl, techUrl, candidates };

  } catch (error) {
    console.error("Scraping failed:", error);
    return { candidates: [] };
  }
};

export const extractMetadataFromTenderFile = async (file: File): Promise<{ 
  name: string; 
  adminUrl: string; 
  techUrl: string; 
  tenderPageUrl: string;
  budget: string;
  scoringSystem: string; 
  allLinks: string[]; 
}> => {
  const ai = getAiClient();
  const modelName = "gemini-2.5-flash";
  const filePart = await fileToPart(file);

  const prompt = `
    Analiza este documento de licitación (Hoja Resumen). Extrae los siguientes datos con precisión:
    
    1. NAME: Título completo del expediente.
    2. BUDGET: Presupuesto base de licitación o valor estimado (SIN IMPUESTOS). Incluye el símbolo de moneda.
    3. SCORING SYSTEM: Resume brevemente los criterios de adjudicación. Ej: "Precio 60%, Técnico 40%".
    4. TENDER PAGE URL: Enlace a la plataforma de contratación.
    5. ADMIN URL: Enlace directo al Pliego Administrativo (PCAP).
    6. TECH URL: Enlace directo al Pliego Técnico (PPT).
    7. ALL LINKS: Lista EXHAUSTIVA de TODOS los enlaces web (http/https/www) que visualmente aparezcan en el texto del documento.
    
    Responde estrictamente en JSON.
  `;

  const responseSchema: Schema = {
    type: Type.OBJECT,
    properties: {
      name: { type: Type.STRING },
      budget: { type: Type.STRING },
      scoringSystem: { type: Type.STRING },
      tenderPageUrl: { type: Type.STRING },
      adminUrl: { type: Type.STRING },
      techUrl: { type: Type.STRING },
      allLinks: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
    required: ["name"],
  };

  try {
    const response = await ai.models.generateContent({
      model: modelName,
      contents: [{ role: 'user', parts: [filePart, { text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: responseSchema,
      },
    });

    const text = response.text;
    if (!text) return { name: "", adminUrl: "", techUrl: "", tenderPageUrl: "", budget: "", scoringSystem: "", allLinks: [] };
    return JSON.parse(text);

  } catch (error) {
    console.error("Error extracting metadata:", error);
    throw error;
  }
};

// ... (Rest of system prompt builder and analysis logic) ...
export const buildAnalysisSystemPrompt = (rules: string) => {
  return `
    Actúa como un Analista Senior de Licitaciones Públicas (Bid Manager).
    Analiza los pliegos (PCAP y PPT).
    
    REGLAS DE NEGOCIO:
    ${rules}
    
    DECISIÓN FINAL: KEEP, DISCARD, REVIEW.

    Estructura de respuesta JSON requerida:
    - Economic Analysis
    - Scope
    - Resources
    - Solvency
    - Strategy
    - Scoring Breakdown (Price, Formula, Value) with Subcriteria.
  `;
};

export const analyzeTenderWithGemini = async (
  tender: TenderDocument,
  rules: string
): Promise<AnalysisResult> => {
  const ai = getAiClient(); // LAZY LOAD HERE
  const modelName = "gemini-2.5-flash";

  // Use the shared builder so the prompt is consistent with what the user sees
  const systemInstruction = buildAnalysisSystemPrompt(rules);

  const parts: any[] = [];

  parts.push({
    text: `
      --- TENDER INFO ---
      Name: ${tender.name}
      Budget: ${tender.budget || "Not specified"}
      Scoring: ${tender.scoringSystem || "Not specified"}
      Source URL: ${tender.tenderPageUrl || "N/A"}
      
      --- ATTACHED DOCUMENTS FOR ANALYSIS ---
    `
  });

  if (tender.summaryFile) {
    try { parts.push({ text: "--- DOCUMENTO 1: HOJA RESUMEN ---" }); parts.push(await fileToPart(tender.summaryFile)); } catch (e) {}
  }
  if (tender.adminFile) {
    try { parts.push({ text: "--- DOCUMENTO 2: PLIEGO ADMINISTRATIVO (PCAP) ---" }); parts.push(await fileToPart(tender.adminFile)); } catch (e) {}
  }
  if (tender.techFile) {
    try { parts.push({ text: "--- DOCUMENTO 3: PLIEGO TÉCNICO (PPT) ---" }); parts.push(await fileToPart(tender.techFile)); } catch (e) {}
  }

  const responseSchema: Schema = {
    type: Type.OBJECT,
    properties: {
      decision: { type: Type.STRING, enum: ["KEEP", "DISCARD", "REVIEW"] },
      summaryReasoning: { type: Type.STRING },
      economic: { type: Type.OBJECT, properties: { budget: { type: Type.STRING }, model: { type: Type.STRING }, basis: { type: Type.STRING } } },
      scope: { type: Type.OBJECT, properties: { objective: { type: Type.STRING }, deliverables: { type: Type.ARRAY, items: { type: Type.STRING } } } },
      resources: { type: Type.OBJECT, properties: { duration: { type: Type.STRING }, team: { type: Type.STRING }, dedication: { type: Type.STRING } } },
      solvency: { type: Type.OBJECT, properties: { certifications: { type: Type.STRING }, specificSolvency: { type: Type.STRING }, penalties: { type: Type.STRING } } },
      strategy: { type: Type.OBJECT, properties: { angle: { type: Type.STRING } } },
      scoring: { type: Type.OBJECT, properties: { priceWeight: { type: Type.NUMBER }, formulaWeight: { type: Type.NUMBER }, valueWeight: { type: Type.NUMBER }, details: { type: Type.STRING }, subCriteria: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { label: { type: Type.STRING }, weight: { type: Type.NUMBER }, category: { type: Type.STRING, enum: ["PRICE", "FORMULA", "VALUE"] } } } } }, required: ["priceWeight", "formulaWeight", "valueWeight", "details", "subCriteria"] },
    },
    required: ["decision", "summaryReasoning", "economic", "scope", "resources", "solvency", "strategy", "scoring"],
  };

  try {
    const response = await ai.models.generateContent({
      model: modelName,
      contents: [{ role: 'user', parts: parts }],
      config: {
        systemInstruction: systemInstruction,
        responseMimeType: "application/json",
        responseSchema: responseSchema,
      },
    });

    const text = response.text;
    if (!text) throw new Error("No response from Gemini");

    return JSON.parse(text);

  } catch (error) {
    console.error("Gemini API Error:", error);
    throw error;
  }
};