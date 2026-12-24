@extends('layout')
@section('title', $book->title)
@section('description', 'Libro de '.$book->author)
@section('canonical', '/libros/'.$book->id)
@section('content')
<h1>{{ $book->title }}</h1>
<p>{{ $book->author }}</p>
<p>Precio: {{ number_format($book->price, 2, ',', '.') }} €. Ejemplares: {{ $book->stock }}</p>
@if (request()->has('ok'))
<p class="ok">Préstamo registrado.</p>
@endif
@foreach ($errors as $error)
<p class="error">{{ $error }}</p>
@endforeach
<form method="post" action="/libros/{{ $book->id }}">
@csrf
<label>Nombre <input name="reader" value="{{ $reader }}"></label>
<label>Correo <input name="email" value="{{ $email }}"></label>
<button>Pedir prestado</button>
</form>
@endsection
