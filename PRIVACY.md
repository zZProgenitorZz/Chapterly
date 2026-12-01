# Chapterly privacy policy

Chapterly is a Chrome extension that reads web novel chapters aloud.

## In the default mode, text stays on your computer

By default, Chapterly generates speech in your browser. The text of the chapters you read is processed locally and never leaves your computer.

The only network traffic Chapterly itself causes is downloading the voice model from Hugging Face (huggingface.co and its content delivery network). This happens once, the first time you read. After that, the model is kept in your browser and Chapterly works offline.

## Settings

Your settings, such as the voice, speed and reading options, are stored with Chrome sync. If you are signed in to Chrome with sync turned on, Google syncs them between your devices.

Where you stopped in each novel is stored on this computer only.

## Own server mode

If you choose **Own server (advanced)** in Settings, Chapterly sends the text it reads to the server address you enter, and to no one else. That server is yours: what happens to the text there depends on how you set it up. For example, the Chapterly backend can pass text on to Microsoft Azure if you configure Azure voices.

An API token you enter for your server is stored on this computer only and is never synced.

## No analytics, no tracking

Chapterly has no analytics and no tracking. It collects no personal data and sends nothing to its developers.

## Site access

Chapterly asks for access to a site only when you start reading on it, so that it can read the chapter text and highlight the paragraph being read. It does not read other pages.
