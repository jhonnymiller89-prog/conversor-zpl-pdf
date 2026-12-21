# Conversor ZPL para PDF

Site em React + Node.js para converter etiquetas ZPL em PDF com fluxo profissional.

## Recursos

- Upload de arquivos `.zpl`, `.txt` e `.zip`.
- Conversão de múltiplos arquivos ao mesmo tempo.
- Campo para colar ZPL manualmente.
- Análise prévia com quantidade de etiquetas e avisos.
- Pré-visualização das etiquetas antes do PDF.
- Tamanhos 10x15, 10x10, 10x7 e 10x5 cm.
- Resoluções 203, 300, 600 e 152 dpi.
- Ajuste de margem, escala e rotação.
- Downloads recentes locais e histórico compartilhado de gerações de PDF por operador.
- Painel local para preferências do usuário.

## Rodar no computador local

```bash
pnpm install
pnpm build
LOCAL_HISTORY_DIR="$HOME/.jm-history" HOST=127.0.0.1 PORT=3002 pnpm start
```

Acesse:

```text
http://127.0.0.1:3002
```

Configure APP_PASSWORD e SESSION_SECRET no ambiente. Sem DATABASE_URL, o teste local usa PGlite no diretório indicado (apenas uma instância). Não use a base de teste em produção.

## Publicar para acessar de qualquer computador

Configure DATABASE_URL com a conexão PostgreSQL (TLS com verificação de certificado) e HISTORY_KEY com uma chave aleatória estável. Preserve a chave para recuperar as cópias. O servidor cria print_history e os índices. HISTORY_LIMIT_MB define o limite de referência (padrão: 1000 MB); pg_database_size é uma estimativa da base atual, não do projeto inteiro.

Se houver falha de gravação, o navegador atualizado guarda o recibo cifrado em IndexedDB e tenta reenviar a cada minuto com o site aberto e autenticado. O backup local incremental roda ao acessar o site, diariamente e após novas gerações. A restauração pela aba Histórico reenvia registros sem substituir lotes existentes. Limpar os dados do navegador, usar uma sessão privada ou perder a chave pode causar perda das cópias e pendências. Mantenha também exportações externas.

O jeito mais simples é usar Render:

1. Crie uma conta em https://render.com.
2. Envie este projeto para um repositório no GitHub.
3. No Render, escolha **New > Blueprint**.
4. Selecione o repositório.
5. O Render vai ler o arquivo `render.yaml`.
6. Depois do deploy, ele gera uma URL pública para acessar de qualquer computador.

## Observação sobre privacidade

A renderização das etiquetas usa a API externa do Labelary. Isso significa que o conteúdo ZPL enviado para conversão é encaminhado ao Labelary para virar imagem antes de ser colocado no PDF.

O banco guarda data e hora de geração (não confirmação física), operador declarado, loja, marketplace, identificadores de pedido e rastreio, grupos, contagens e resumos SHA-256 das etiquetas para alertas de repetição. Não guarda PDFs, ZPL ou planilhas. Todos os usuários autenticados podem consultar e exportar esses registros. Defina retenção e backups com o administrador do banco. Limpar downloads locais não apaga o histórico central.

Cada geração conta novamente, inclusive reimpressões confirmadas. O filtro de pedido seleciona lotes por loja; os totais e o Excel incluem os lotes encontrados e o detalhe filtra as linhas. Sem dados legíveis, uma etiqueta conta como um pedido e os campos desconhecidos ficam sem identificação.
