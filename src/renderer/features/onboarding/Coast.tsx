import './coast.css';

export function Coast() {
  return (
    <div class="first-coast" aria-hidden="true">
      <svg viewBox="0 0 640 184" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <path id="th-tree" d="M0 0L-2 9L-1 8L-4 15L-2 14L-5 20L-1 19L-1 23H1V19L5 20L2 14L4 15L1 8L2 9Z" />
          <path
            id="th-bird"
            d="M0 0q6 0 9 5q4-5 11-4"
            stroke="currentColor"
            fill="none"
            stroke-width="1.7"
            stroke-linecap="round"
          />
          <pattern id="th-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(28)">
            <path d="M0 0V4" stroke="var(--coast-deep)" stroke-width=".9" />
          </pattern>
          <pattern id="th-water" width="124" height="19" patternUnits="userSpaceOnUse">
            <path
              d="M5 9h13m5 0h3m14 5h39m8 0h2m8-6h11M67 3h14m5 0h4"
              fill="none"
              stroke="var(--coast-foam)"
              stroke-width="1.2"
              stroke-linecap="round"
            />
          </pattern>
          <clipPath id="th-wet">
            <path d="M36 122Q98 117 150 118H601L559 126L604 130L529 137L569 141L504 148L515 151L454 158L479 162L370 167L402 171L287 176L301 171L198 167L215 163L118 157L147 154L70 144L101 141L42 134L92 130Z" />
          </clipPath>
        </defs>
        <path
          d="M36 116H602M216 49h65m-47-5h19m-3 10h55m-167 7h39m-23-4h11m150-32h29m-17-4h8"
          fill="none"
          stroke="var(--coast-ridge)"
          stroke-width="1.2"
          opacity=".75"
          stroke-linecap="round"
        />
        <circle cx="313" cy="78" r="41" fill="var(--coast-sun)" />
        <path
          d="M244 69h49m-31 5h20m54 9h43m-39 4h22"
          fill="none"
          stroke="var(--surface)"
          stroke-linecap="round"
          stroke-width="2.5"
        />
        <path
          d="M72 119L110 103L144 106L192 87L209 90L238 80L286 101L297 99L329 107L362 93L380 94L413 78L467 96L536 84L593 118Z"
          fill="var(--coast-horizon)"
        />
        <path
          d="M67 118L108 101L122 106L165 87L175 90L214 110L229 106L259 111L281 118H321L373 107L397 94L416 98L462 82L520 109L580 119Z"
          fill="var(--coast-ridge)"
        />
        <path
          d="M45 118L93 108L103 110L119 104L167 115L201 117L214 119H42ZM321 119L376 113L389 108L416 110L485 115L566 119Z"
          fill="var(--coast-sea)"
        />
        <g clip-path="url(#th-wet)">
          <path fill="var(--coast-lagoon)" d="M0 118H640V184H0Z" />
          <path
            class="coast-wave-a"
            d="M20 123Q122 116 212 130T365 130Q464 113 624 127V184H0Z"
            fill="var(--coast-sea)"
            opacity=".73"
          />
          <path
            d="M288 119h48l-12 3 15 2-29 2 13 2-20 2 25 2-31 2 16 3-10 3 28 1-9-3 18-4-6-4 12-1 6-6-15-4z"
            fill="var(--coast-sun)"
            opacity=".61"
          />
          <path
            class="coast-wave-b"
            d="M38 132Q145 127 187 140T330 146Q438 123 569 135V176H18Z"
            fill="var(--coast-pine)"
            opacity=".65"
          />
          <path d="M0 119H640V180H0Z" fill="url(#th-water)" opacity=".78" />
          <path
            d="M22 131q48-9 122 0t103 6m87 9q83-12 118-10t160-7M106 144q76 1 111 8t128 3m-49 7h60m-40 4h27"
            stroke="var(--coast-foam)"
            fill="none"
            opacity=".75"
            stroke-width="1.3"
          />
        </g>
        <g fill="none" stroke="var(--coast-sea)" stroke-linecap="round" opacity=".7">
          <path d="M59 127h20m-53 3h16m58 20h12m36 7h29m10 4h9m218 9h-18m97-11h-24m-7 4h-10m107-18h-8m24-16h38m-5-6h10" />
          <path d="M256 179h45m11-1h32m13-2h16" />
        </g>
        <g fill="var(--coast-pine)">
          <use href="#th-tree" x="105" y="87" />
          <use href="#th-tree" x="99" y="90" />
          <use href="#th-tree" x="111" y="92" />
          <use href="#th-tree" x="510" y="80" />
          <use href="#th-tree" x="525" y="85" />
          <use href="#th-tree" x="541" y="91" />
          <use href="#th-tree" x="534" y="82" />
          <use href="#th-tree" x="398" y="89" />
          <use href="#th-tree" x="404" y="91" />
        </g>
        <g fill="var(--coast-deep)">
          <use href="#th-tree" transform="translate(518 68) scale(1.35 1.7)" />
          <use href="#th-tree" transform="translate(505 72) scale(1.3 1.5)" />
          <use href="#th-tree" x="526" y="87" />
          <use href="#th-tree" x="421" y="80" />
          <use href="#th-tree" x="414" y="84" />
          <use href="#th-tree" x="553" y="93" />
        </g>
        <g stroke="var(--coast-deep)" stroke-linejoin="round" stroke-width="1.2">
          <path fill="var(--coast-house)" d="M426 105V87l12-9 10 10v15zm46-3V83l10-8 12 7v20Z" />
          <path
            fill="var(--coast-signal)"
            d="M423 88l13-12h17l10 10h-15l-11-7-9 9Zm47-4 12-12h10l10 11h-12l-8-8-9 9Z"
          />
          <path fill="var(--coast-pine)" d="M439 104V92h4v12m-12-13h3v5h-3zm47-2h3v6h-3zm9 0h3v6h-3z" />
          <path fill="var(--coast-white)" d="M445 102l8-56h14l8 56Z" />
          <path d="M449.5 71h21l1.5 11h-24Zm3-17h15.5l1.1 8h-17.3Z" stroke="none" fill="var(--coast-signal)" />
          <path d="M462 47h5l8 55h-11Z" fill="url(#th-hatch)" stroke="none" />
          <path d="M449 43h22v4h-22zm4-13h14v13h-14z" fill="var(--coast-deep)" />
          <path d="M455 32h4v9h-4zm6 0h4v9h-4z" stroke="none" fill="var(--coast-light)" />
          <path d="M450 30l10-7 10 7z" fill="var(--coast-signal)" />
          <path d="M460 24v-7m-10 26v-5h20v5m-13 57V89q3-4 6 0v11" fill="var(--coast-deep)" />
          <path d="M459 65v4m0 6v4" stroke-width="2" />
        </g>
        <g class="coast-beam">
          <path d="M455 37L215 15L249 70Z" fill="var(--coast-ray)" opacity=".32" />
          <circle cx="460" cy="36" r="10" fill="var(--coast-halo)" opacity=".45" />
          <circle cx="460" cy="36" r="5" fill="var(--coast-bulb)" />
        </g>
        <path fill="var(--coast-pine)" d="M366 123l14-10 12-2 14-9 15 2 10-6 31 2 16-4 23 5 21-4 31 12 20 8 5 7Z" />
        <path fill="url(#th-hatch)" d="M379 120l26-17 15 1 29 15 28-21 22 4 17 14Z" />
        <path
          fill="var(--coast-deep)"
          d="M352 126l23-7 9 3 23-15 18 1 11 9 21-3 15-11 22 1 23-5 21 11 17-1 36 15-43 3-7-3-32 7-42-4-20 3-27-6-16 4Z"
        />
        <path
          d="M361 128l44 2 17-4 22 6h26m14 0h18l19-3 16 1m14-4h35m-176-13 14-3m37 6 15-9 10 1m23-3 8-1 10 5"
          fill="none"
          stroke="var(--coast-foam)"
          stroke-width="1.2"
          opacity=".78"
        />
        <g class="coast-wave-b">
          <path d="M176 137h47l-9 6h-30Z" fill="var(--coast-deep)" />
          <path d="M201 96v42" stroke="var(--coast-deep)" stroke-width="1.5" />
          <path d="M198 101q-7 20-19 31l19-1Z" fill="var(--coast-signal)" />
          <path d="M204 104l17 29-17-2Z" fill="var(--coast-sail)" />
          <path d="M171 144h56m-45 4h32" stroke="var(--coast-foam)" stroke-linecap="round" stroke-width="1.5" />
        </g>
        <g style={{ color: 'var(--coast-pine)' }}>
          <use href="#th-bird" transform="translate(371 50) rotate(-12) scale(.74)" />
          <use href="#th-bird" transform="translate(393 39) rotate(-3) scale(.48)" />
          <use href="#th-bird" transform="translate(351 43) rotate(-16) scale(.4)" />
        </g>
        <path
          class="coast-trail"
          d="M62 80C126 104 164 26 217 31"
          fill="none"
          stroke="var(--coast-sea)"
          stroke-linecap="round"
          stroke-dasharray="2 5"
          stroke-width="1.3"
        />
        <g transform="translate(234 26) rotate(-9)">
          <g class="coast-plane">
            <path d="M-20-3L22-9L-9 4Z" fill="var(--coast-sun)" />
            <path d="M-9 4L-7 15L22-9Z" fill="var(--coast-fold)" />
            <path d="M-5 6L22-9L4 13Z" fill="var(--coast-signal)" />
            <path d="M-7 15L-5 6L0 10Z" fill="var(--coast-sun)" />
          </g>
        </g>
      </svg>
    </div>
  );
}
