🏗️ Arkitektura e Sistemit (Si do të funksionojë?)

Zinxhiri i një kërkesë nga ndërfaqja deri te ekzekutimi kalon në 4 hapa kryesorë:

    Frontend (GUI): Një formë e thjeshtë (HTML/JS ose React) ku futen: Emri i aplikacionit, Git Repository URL, dega (branch) dhe Environment Variables (.env).

    Backend API (Node.js & Express): Truri i sistemit. Merr të dhënat nga forma, i ruan në databazë, klonon kodin, ndërton imazhin Docker dhe nis kontejnerin.

    Docker Engine (Local Socket): Ekzekuton, izolon dhe menaxhon ciklin e jetës së kontejnerëve.

    Caddy (Reverse Proxy): Drejton trafikun automatikisht nga app-name.domeni-yt.com te porta e brendshme e kontejnerit.

🛠️ Mjetet (Tech Stack) që të Duhen

    Backend: Node.js me Express.js (për të krijuar API-të REST për krijimin, fshirjen dhe monitorimin e aplikacioneve).

    Biblioteka Docker për Node.js (dockerode): Në vend që Express të ekzekutojë komanda child_process në terminal, përdor paketën dockerode në npm. Është API zyrtare e Docker për Node.js dhe të lejon të kontrollosh kontejnerët, të ndërtosh imazhe (docker build) dhe të lexosh log-et programatikisht.

    Databaza: PostgreSQL (që e ke në dizajnimin tënd ose në Docker) për të ruajtur përdoruesit, projektet, portat e alokuara dhe statusin e deploy-ve.

    Git Management: simple-git (paketë npm) për të klonuar ose tërhequr kodin nga GitHub/GitLab në server kur bëhet një deploy i ri.

    Reverse Proxy Automation: Caddy (që e ke instaluar tashmë). Backend-i yt do të shtojë rreshta konfigurimi te Caddyfile (ose do të përdorë API-në e Caddy-t) sa herë që një aplikacion i ri ngrihet, duke i dhënë një nëndomen unik.

📋 Plani i Ndërtimit (Hapat e Zbatimit)
Faza 1: Baza e të Dhënave dhe CRUD API (Express)

    Krijo tabelën e projekteve në PostgreSQL (id, name, repo_url, port, status, subdomain).

    Ndërto endpoint-et në Express:

        POST /api/deploy -> Merr të dhënat e formularit.

        GET /api/apps -> Shfaq listën e aplikacioneve dhe statusin e tyre.

        DELETE /api/apps/:id -> Fshin kontejnerin dhe liron portën.

Faza 2: Motori i Ndërtimit (Git + Docker Build)

Kur përdoruesi bën "Deploy":

    Backend-i shkarkon kodin e repository-t në një folder të përkohshëm në ~/minipaas/builds/.

    Gjeneron automatikisht një Dockerfile të thjeshtë nëse projekti nuk ka (p.sh. për Node.js zbulon skedarin package.json dhe krijon një Dockerfile standard).

    Përdor dockerode për të ndërtuar imazhin: docker build -t app-name ..

Faza 3: Alokimi i Portave dhe Nisja e Kontejnerit

    Backend-i gjen një portë të lirë në sistem (p.sh. nga 4000 deri në 4999).

    Ndez kontejnerin e izoluar duke e lidhur vetëm në 127.0.0.1 (që të respektojë UFW-në tonë):
    JavaScript

    // Shembull me dockerode
    docker.createContainer({
      Image: 'app-name:latest',
      name: 'app-id-123',
      HostConfig: {
        PortBindings: { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "4001" }] },
        Memory: 536870912 // Kufiri 512MB RAM
      }
    }).then(container => container.start());

Faza 4: Integrimi me Caddy (Nëndomenet Automatike)

    Pasi kontejneri të niset në portën 4001, backend-i yt shton një bllok te Caddyfile:
    Plaintext

    app-name.të_gjithë_domeni_yt.com {
        reverse_proxy 127.0.0.1:4001
    }

    Bën një caddy reload automatik nga Node.js, dhe brenda 1 sekonde aplikacioni është live me HTTPS të aktivizuar nga Caddy!