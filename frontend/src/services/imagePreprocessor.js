
const DEFAULT_OPTIONS = {
  maxDimension: 2400,
  minWidth: 1000,
  contrast: 1.35,
  grayscale: true,
  denoise: true,
};

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(file);

    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };

    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Unable to load receipt image."));
    };

    image.src = url;
  });
}

function calculateDimensions(width, height, options) {
  const { maxDimension, minWidth } = options;

  let scale = width < minWidth
    ? minWidth / width
    : 1;

  scale = Math.min(
    scale,
    maxDimension / Math.max(width, height)
  );

  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function clamp(value) {
  return Math.max(0, Math.min(255, value));
}

function enhanceImage(imageData, options) {
  const pixels = imageData.data;

  for (let i = 0; i < pixels.length; i += 4) {
    if (options.grayscale) {
      const gray =
        pixels[i] * 0.299 +
        pixels[i + 1] * 0.587 +
        pixels[i + 2] * 0.114;

      const enhanced = clamp(
        (gray - 128) * options.contrast + 128
      );

      pixels[i] = enhanced;
      pixels[i + 1] = enhanced;
      pixels[i + 2] = enhanced;
    } else {
      for (let channel = 0; channel < 3; channel++) {
        pixels[i + channel] = clamp(
          (pixels[i + channel] - 128) *
            options.contrast + 128
        );
      }
    }
  }

  return imageData;
}

function reduceNoise(imageData) {
  const { width, height, data } = imageData;
  const source = new Uint8ClampedArray(data);
  const values = new Uint8Array(9);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      let index = 0;

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const position =
            ((y + dy) * width + (x + dx)) * 4;

          values[index++] = source[position];
        }
      }

      values.sort();

      const position = (y * width + x) * 4;
      const median = values[4];
      const original = source[position];

      // Conservative filtering of isolated noise.
      if (Math.abs(original - median) > 70) {
        const corrected = Math.round(
          original * 0.5 + median * 0.5
        );

        data[position] = corrected;
        data[position + 1] = corrected;
        data[position + 2] = corrected;
      }
    }
  }

  return imageData;
}

export async function preprocessReceipt(
  file,
  customOptions = {}
) {
  if (!(file instanceof Blob) || file.size === 0) {
    throw new Error("Please select a valid receipt image.");
  }

  const options = {
    ...DEFAULT_OPTIONS,
    ...customOptions,
  };

  const startTime = performance.now();

  const image = await loadImage(file);

  const dimensions = calculateDimensions(
    image.naturalWidth,
    image.naturalHeight,
    options
  );

  const canvas = document.createElement("canvas");

  canvas.width = dimensions.width;
  canvas.height = dimensions.height;

  const context = canvas.getContext("2d", {
    willReadFrequently: true,
  });

  if (!context) {
    throw new Error("Canvas processing is unavailable.");
  }

  context.fillStyle = "#FFFFFF";
  context.fillRect(0, 0, canvas.width, canvas.height);

  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";

  context.drawImage(
    image,
    0,
    0,
    canvas.width,
    canvas.height
  );

  let imageData = context.getImageData(
    0,
    0,
    canvas.width,
    canvas.height
  );

  imageData = enhanceImage(imageData, options);

  if (options.denoise && options.grayscale) {
    imageData = reduceNoise(imageData);
  }

  context.putImageData(imageData, 0, 0);

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) {
        resolve(result);
      } else {
        reject(new Error("Image preprocessing failed."));
      }
    }, "image/png");
  });

  return {
    blob,
    width: canvas.width,
    height: canvas.height,
    originalWidth: image.naturalWidth,
    originalHeight: image.naturalHeight,
    processingTime: Math.round(
      performance.now() - startTime
    ),
  };
}

export default preprocessReceipt;
