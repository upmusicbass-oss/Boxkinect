# Boxkinect

Aplicação web experimental para detectar e contar golpes básicos de boxe usando a câmera do navegador.

## Executar

Abra `index.html` em um servidor local (a câmera exige HTTPS ou `localhost`). Por exemplo, com Python instalado:

```bash
python3 -m http.server 8000
```

Depois acesse `http://localhost:8000` e permita o acesso à câmera. O aplicativo inclui o runtime do MediaPipe e o modelo de pose no próprio repositório, sem depender de CDN ou conexão à internet após o site ser carregado.

## MVP

- Identifica pose corporal pela câmera e desenha o esqueleto sobre a imagem.
- Conta jab, direto e gancho com detecção suavizada, seletor de sensibilidade (Equilibrada, Alta e Rigorosa) e fases de guarda, golpe e retorno; escolha a base (ortodoxa/canhota) para separar mão da frente e de trás.
- Mostra contagem por golpe e duração da sessão.
- Um boneco reage visualmente a cada golpe detectado, com efeito sonoro de impacto; o som pode ser ativado ou silenciado pelo botão de nota musical.
- O vídeo é processado localmente no navegador e não é gravado nem enviado pelo app.

Você pode ajustar a sensibilidade entre **Equilibrada** (padrão, reduz falsos positivos), **Alta** (máxima resposta para golpes curtos) e **Rigorosa** (exige extensão e velocidade maiores). Para segmentar melhor, mantenha os dois punhos perto do queixo até o indicador mostrar “GUARDA”.

A classificação é aproximada: uma câmera RGB 2D pode confundir golpes, especialmente com oclusões, pouca luz, enquadramento incompleto ou câmera em ângulo. O app não substitui orientação de um treinador e não avalia segurança ou qualidade técnica. Use espaço livre e não golpeie objetos ou pessoas.

## Compatibilidade

Navegador moderno com suporte a câmera e WebAssembly. Acesso à câmera requer uma origem segura (`localhost` ou HTTPS). O modelo e a biblioteca ficam em `vendor/mediapipe`.

Para a câmera reconhecer melhor os golpes, posicione-a na altura do peito, ilumine o corpo pela frente (evite uma janela muito clara atrás de você) e mantenha rosto, ombros e punhos visíveis no enquadramento. O detector usa também a escala 3D para reduzir erros quando o corpo gira de lado e tolera oclusões curtas dos punhos.

## App Android Nativo (`android/`)

O repositório também inclui um aplicativo Android nativo em **Kotlin + Jetpack Compose + CameraX + Google ML Kit Pose Detection** dentro da pasta `android/`:

- Roda **100% offline e local** com entrada direta `YUV_420_888` (zero cópia de `Bitmap`) e aceleração automática **GPU / NNAPI / CPU** do ML Kit.
- Inclui dois modelos FP16 selecionáveis no app: **Rápido (Base)** e **Preciso (Accurate)**.
- Mesmo algoritmo de detecção com filtro One-Euro, escala 2D/3D, seletor de **Base**, **Sensibilidade**, troca de câmera (frontal/traseira), FPS ao vivo, tela sempre acesa durante o treino e som sintetizado nativo via `AudioTrack`.

### Compilar e testar o Android

```bash
cd android
./gradlew testDebugUnitTest
./gradlew assembleRelease
```

O APK gerado fica em `android/app/build/outputs/apk/release/app-release.apk`.

## Testes (Web)

```bash
node --test tests/punch-detector.test.mjs
```

