/** @type {import('tailwindcss').Config} */
export default {
  content: [
    './index.html',
    './src/**/*.{ts,tsx,html}',
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-ui)'],
        display: ['var(--font-ui)'],
        mono: ['var(--font-ui)'],
      },
      colors: {
        pine: '#21473B',
        moss: '#2F6A4F',
        amber: '#D08A2D',
        ember: '#AF4D38',
        ink: '#14201B',
        mist: '#EEF2EC',
        sand: '#F4EFE5',
      },
    },
  },
}
