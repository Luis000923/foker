@extends('layout')
@section('title', 'Préstamos')
@section('description', 'Panel de préstamos')
@section('canonical', '/prestamos')
@section('content')
<h1>Préstamos</h1>
<p>Hola, {{ session('user') }}</p>
<table>
<tr><th>Libro</th><th>Lector</th><th>Correo</th></tr>
@foreach ($loans as $loan)
<tr><td>{{ $loan->book->title }}</td><td>{{ $loan->reader }}</td><td>{{ $loan->email }}</td></tr>
@endforeach
</table>
@endsection
